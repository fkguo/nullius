import { ARXIV_PAPER_SOURCE, HEPDATA_DOWNLOAD } from '@nullius/shared';
import { getDataRootInfo, getDownloadsDir, projectHepDataSubdir } from '../../data/dataDir.js';
import { TOOL_SPECS as ARXIV_TOOL_SPECS } from '@nullius/arxiv-mcp/tooling';
import { TOOL_SPECS as HEPDATA_MCP_TOOL_SPECS } from '@nullius/hepdata-mcp/tooling';
import type { ToolSpec } from './types.js';

export const RAW_PROJECT_EXTENSION_TOOL_SPECS: Omit<ToolSpec, 'riskLevel'>[] = [
  ...HEPDATA_MCP_TOOL_SPECS.map(
    (spec): Omit<ToolSpec, 'riskLevel'> => ({
      name: spec.name,
      title: spec.title,
      tier: 'consolidated',
      exposure: spec.exposure,
      description: String(spec.description ?? '').trim(),
      zodSchema: spec.zodSchema,
      handler: params => {
        const root = getDataRootInfo().project_root;
        return spec.handler(params, spec.name === HEPDATA_DOWNLOAD && root
          ? { dataDir: () => projectHepDataSubdir(root, 'hepdata') }
          : undefined);
      },
    })
  ),
  ...ARXIV_TOOL_SPECS.map(
    (spec): Omit<ToolSpec, 'riskLevel'> => ({
      name: spec.name,
      title: spec.title,
      tier: 'consolidated',
      exposure: spec.exposure,
      description: String(spec.description ?? '').trim(),
      zodSchema: spec.zodSchema,
      handler: (params) => spec.handler(params, spec.name === ARXIV_PAPER_SOURCE && params.mode === 'content'
        ? { output_dir: getDownloadsDir() }
        : {}),
    })
  ),
];
