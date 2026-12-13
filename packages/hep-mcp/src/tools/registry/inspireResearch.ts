import {
  INSPIRE_TOPIC_ANALYSIS,
  INSPIRE_NETWORK_ANALYSIS,
  INSPIRE_FIND_CONNECTIONS,
  INSPIRE_TRACE_ORIGINAL_SOURCE,
  INSPIRE_PARSE_LATEX,
  INSPIRE_PAPER_SOURCE,
  INSPIRE_CLEANUP_DOWNLOADS,
  INSPIRE_VALIDATE_BIBLIOGRAPHY,
} from '@nullius/shared';
import { notFound, upstreamError } from '@nullius/shared';
import { OutputBatch, resolveOutputDir } from '../../core/outputDir.js';
import type { ToolSpec } from './types.js';
import {
  FindConnectionsToolSchema,
  TopicAnalysisToolSchema,
  NetworkAnalysisToolSchema,
  TraceOriginalSourceToolSchema,
  PaperSourceToolSchema,
  InspireParseLatexToolSchema,
  CleanupDownloadsToolSchema,
  ValidateBibliographyToolSchema,
  hashParseLatexRequest,
  isNoLatexSourceError,
} from './inspireSchemas.js';

export const RAW_INSPIRE_RESEARCH_TOOL_SPECS: Omit<ToolSpec, 'riskLevel'>[] = [
  {
    name: INSPIRE_PARSE_LATEX,
    title: 'Parse paper LaTeX',
    tier: 'consolidated',
    exposure: 'standard',
    description:
      'Parse LaTeX content and extract selected components, writing `parse_latex_<hash>.json` into output_dir inside project_root (network; returns its project-relative path + summary).',
    zodSchema: InspireParseLatexToolSchema,
    handler: async (params, ctx) => {
      const { parseLatexContent } = await import('../research/parseLatexContent.js');
      // Options not given stay absent, so the parser's defaults apply to them.
      const options = params.options
        ? Object.fromEntries(Object.entries(params.options).filter(([, value]) => value !== undefined))
        : undefined;
      const selection = {
        ...(params.manifest_sha256 ? { manifest_sha256: params.manifest_sha256 } : {}),
        ...(params.source_output_dir ? { source_output_dir: params.source_output_dir } : {}),
      };
      const generatedAt = new Date().toISOString();
      const output = resolveOutputDir(params.output_dir);
      const batch = new OutputBatch(output);

      try {
        const result = await parseLatexContent({
          identifier: params.identifier,
          components: params.components,
          options,
          ...selection,
          ...(ctx.createMessage ? { _mcp: { createMessage: ctx.createMessage } } : {}),
        });

        const hash = hashParseLatexRequest({
          identifier: params.identifier,
          components: params.components,
          options,
          manifest_sha256: result.metadata.manifest_sha256,
        });
        const artifactName = `parse_latex_${hash}.json`;
        batch.reserve({ artifact_name: artifactName });
        const ref = batch.json(artifactName, {
          version: 1,
          generated_at: generatedAt,
          output_dir: output.relative,
          tool: INSPIRE_PARSE_LATEX,
          request: {
            identifier: params.identifier,
            components: params.components,
            options: options ?? null,
            ...selection,
          },
          result,
        });
        await batch.publish();

        return {
          path: ref.path,
          summary: {
            artifact_name: ref.name,
            output_dir: output.relative,
            identifier: params.identifier,
            components: params.components,
            metadata: {
              arxiv_id: result.metadata.arxiv_id,
              resolved_arxiv_id: result.metadata.resolved_arxiv_id,
              source_sha256: result.metadata.source_sha256,
              manifest_sha256: result.metadata.manifest_sha256,
              manifest_path: result.metadata.manifest_path,
              unresolved_includes: result.metadata.unresolved_includes,
              source_file: result.metadata.source_file,
              title: result.metadata.title,
            },
            counts: result.summary.counts,
          },
        };
      } catch (err) {
        if (isNoLatexSourceError(err)) {
          const message = err instanceof Error ? err.message : String(err);
          throw batch.discard(notFound(message, {
            output_dir: output.relative,
            identifier: params.identifier,
            components: params.components,
          }));
        }
        throw batch.discard(err);
      }
    },
  },




  {
    name: INSPIRE_TOPIC_ANALYSIS,
    title: 'INSPIRE topic analysis',
    tier: 'consolidated',
    exposure: 'standard',
    maturity: 'stable',
    description:
      'Bounded publication timeline and topic metadata views (network). Modes: timeline/evolution/all. No emerging-paper or scientific-promise ranking.',
    zodSchema: TopicAnalysisToolSchema,
    handler: async params => {
      const { analyzeTopicUnified } = await import('../research/topicAnalysis.js');
      return analyzeTopicUnified(params);
    },
  },
  {
    name: INSPIRE_NETWORK_ANALYSIS,
    title: 'Citation network analysis',
    tier: 'consolidated',
    exposure: 'standard',
    maturity: 'stable',
    description:
      'Unified network analysis tool (network). Modes: citation/collaboration.',
    zodSchema: NetworkAnalysisToolSchema,
    handler: async params => {
      const { analyzeNetwork } = await import('../research/networkAnalysis.js');
      return analyzeNetwork(params);
    },
  },
  {
    name: INSPIRE_FIND_CONNECTIONS,
    title: 'Find paper connections',
    tier: 'consolidated',
    exposure: 'standard',
    maturity: 'stable',
    description:
      'Find structural relationships inside a paper set (network): internal edges, bridge papers, isolated papers, and optional external hubs.',
    zodSchema: FindConnectionsToolSchema,
    handler: async params => {
      const { queryConnections } = await import('../research/connectionRecovery.js');
      return queryConnections(params);
    },
  },
  {
    name: INSPIRE_TRACE_ORIGINAL_SOURCE,
    title: 'Trace source candidates',
    tier: 'consolidated',
    exposure: 'standard',
    maturity: 'stable',
    description:
      'Trace bounded citation metadata to identify source candidates for reading (network). Reports observed citing records and reference-query status; does not determine scientific priority or originality.',
    zodSchema: TraceOriginalSourceToolSchema,
    handler: async params => {
      const { traceOriginalSource } = await import('../research/traceSource.js');
      return traceOriginalSource(params);
    },
  },
  {
    name: INSPIRE_PAPER_SOURCE,
    title: 'INSPIRE paper source',
    tier: 'consolidated',
    exposure: 'standard',
    description: `Unified paper source access tool (network). Modes: urls/content/metadata/auto (downloads arXiv sources/PDFs and optionally extracts).

- 'urls': Only return download URLs without downloading (fast check)
- 'content': Actually download and extract paper source (LaTeX or PDF). Use this mode to download arXiv LaTeX source.
- 'metadata': Get arXiv metadata and source availability info
- 'auto': Get URLs first with availability check, but does NOT automatically download

To download arXiv LaTeX source, use mode='content' with options.prefer='latex' and options.extract=true.

Source snapshots are retained. Pass content.manifest_sha256 to parsing and bibliography validation. If you set options.output_dir within the active data root, pass that value as source_output_dir too.`,
    zodSchema: PaperSourceToolSchema,
    handler: async params => {
      const { resolveArxivIdRich } = await import('../../utils/resolveArxivId.js');
      const resolved = await resolveArxivIdRich(params.identifier);
      if (!resolved.arxivId) {
        if (params.mode === 'urls' || params.mode === 'auto') {
          return {
            mode: params.mode,
            identifier: params.identifier,
            provenance: { downloaded: false, retrieval_level: 'urls_only' },
            urls: {
              has_source: false,
              source_available: null,
              ...(resolved.doi ? { doi_url: `https://doi.org/${resolved.doi}` } : {}),
              ...(resolved.recid ? { inspire_url: `https://inspirehep.net/literature/${resolved.recid}` } : {}),
            },
          };
        }
        if (params.mode === 'content') {
          throw notFound('Could not resolve arXiv ID for: ' + params.identifier);
        }
        if (params.mode === 'metadata') {
          return {
            mode: params.mode,
            identifier: params.identifier,
            provenance: { downloaded: false, retrieval_level: 'none', source_available: null },
            urls: {
              has_source: false,
              source_available: null,
              ...(resolved.doi ? { doi_url: `https://doi.org/${resolved.doi}` } : {}),
              ...(resolved.recid ? { inspire_url: `https://inspirehep.net/literature/${resolved.recid}` } : {}),
            },
            error: `Could not resolve arXiv ID for: ${params.identifier}`,
          };
        }
        throw new Error(`Could not resolve "${params.identifier}" to an arXiv ID`);
      }
      const { auto_cleanup, output_dir: _outputDir, ...arxivOptions } = params.options ?? {};
      if (params.mode === 'content') {
        const { sourceDirectory } = await import('../../utils/arxivCompat.js');
        const outputDir = sourceDirectory(params.options?.output_dir);
        const { accessPaperSource } = await import('@nullius/arxiv-mcp/tooling');
        const result = await accessPaperSource({
          identifier: resolved.arxivId,
          mode: params.mode,
          options: { ...arxivOptions, output_dir: outputDir },
        });
        if (result.content && !result.content.success) {
          throw upstreamError('Could not retrieve a verified source', result.content);
        }
        result.identifier = params.identifier;
        return result;
      }
      const { accessPaperSource } = await import('@nullius/arxiv-mcp/tooling');
      const result = await accessPaperSource({
        identifier: resolved.arxivId,
        mode: params.mode,
        options: arxivOptions,
      });
      result.identifier = params.identifier;
      if ((params.mode === 'urls' || params.mode === 'auto') && result.urls) {
        const urls = result.urls as unknown as Record<string, unknown>;
        if (resolved.recid) urls.inspire_url = `https://inspirehep.net/literature/${resolved.recid}`;
        if (resolved.doi) urls.doi_url = `https://doi.org/${resolved.doi}`;
      }
      return result;
    },
  },


  {
    name: INSPIRE_CLEANUP_DOWNLOADS,
    title: 'Clean up downloads',
    tier: 'advanced',
    exposure: 'full',
    description:
      'Delete explicitly marked temporary arXiv downloads only. Directories holding source snapshots are retained. Supports `dry_run`, `older_than_hours`, and `arxiv_id` filtering (local-only).',
    zodSchema: CleanupDownloadsToolSchema,
    handler: async params => {
      const { cleanupDownloads } = await import('../research/cleanupDownloads.js');
      return cleanupDownloads(params);
    },
  },
  {
    name: INSPIRE_VALIDATE_BIBLIOGRAPHY,
    title: 'Validate bibliography',
    tier: 'advanced',
    exposure: 'full',
    description:
      'Usability-first bibliography audit for a paper (default: manual non-INSPIRE entries only). Optionally cross-validate against INSPIRE; warnings are non-blocking (network for INSPIRE mode).',
    zodSchema: ValidateBibliographyToolSchema,
    handler: async params => {
      const { validateBibliography } = await import('../research/validateBibliography.js');
      return validateBibliography(params);
    },
  },
];
