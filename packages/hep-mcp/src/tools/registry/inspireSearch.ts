import {
  invalidParams,
  INSPIRE_SEARCH,
  INSPIRE_SEARCH_NEXT,
  INSPIRE_LITERATURE,
  INSPIRE_RESOLVE_CITEKEY,
} from '@nullius/shared';
import { hepInspireSearchExport } from '../../core/inspire/searchExport.js';
import * as api from '../../api/client.js';
import { extractKeyFromBibtex } from '../../utils/bibtex.js';
import { discoveryNextActions, withNextActions } from '../utils/discoveryHints.js';
import type { ToolSpec } from './types.js';
import {
  InspireSearchToolSchema,
  InspireSearchNextToolSchema,
  InspireLiteratureToolSchema,
  InspireResolveCitekeyToolSchema,
  getClassifyPapers,
  preprocessQuery,
} from './inspireSchemas.js';

/** The provider count belongs to the query. Filtering describes only the
 * records actually inspected on this call, including a combined page. */
async function applyReviewMode(result: api.SearchResult, mode: string) {
  const papers = result.papers;
  if (mode === 'mixed' || !papers.length) {
    return { ...result, review: { mode, retained: papers.length, excluded: 0, classification: 'not_requested' } };
  }
  const classify = await getClassifyPapers();
  const classified = classify(papers);
  const reviews = classified.filter(p => p.review_classification?.decision === 'review');
  const others = classified.filter(p => p.review_classification?.decision === 'not_review');
  const uncertain = classified.filter(p => !['review', 'not_review'].includes(p.review_classification?.decision));
  const retained = !reviews.length ? classified : [...others, ...uncertain, ...(mode === 'exclude' ? [] : reviews)];
  return {
    ...result,
    papers: retained,
    review: {
      mode, retained: retained.length, excluded: papers.length - retained.length, uncertain: uncertain.length,
      classification: uncertain.length === classified.length ? 'diagnostic' : 'explicit',
    },
  };
}

export const RAW_INSPIRE_SEARCH_TOOL_SPECS: Omit<ToolSpec, 'riskLevel'>[] = [
  {
    name: INSPIRE_SEARCH,
    title: 'Search INSPIRE',
    tier: 'core',
    exposure: 'standard',
    description: `Search INSPIRE-HEP literature database (network). Supports combining multiple conditions in one query.

Note: Some MCP clients prefix tool names (e.g. \`mcp__hep__inspire_search\`); always use the exact tool name shown by your client.

Author search: Use "a:lastname, firstname" or BAI format "a:Feng.Kun.Guo.1". Do NOT use quotes around author names.

Author disambiguation (needed for common names; INSPIRE holds many authors with the same name):
- Prefer INSPIRE BAI when available: \`a:E.Witten.1\` (stable unique author identifier).
- If you only have a name or an author-page URL, call \`inspire_literature\` with \`mode=get_author\` (BAI, author record id, URL, ORCID, or name). It returns one author, or \`ambiguous: true\` with the matching \`candidates\` and no \`bai\`; choose by affiliation or advisor.
- To list one author's publications, use \`inspire_literature\` with \`mode=get_author_papers\`, or search with \`a:<bai>\`. \`a:<author record id>\` (or \`author:<id>\`) is resolved to the BAI when it stands as its own field operand.

Full-text search: Use "fulltext:" (short form "ft:") to search paper content (not just metadata).
- fulltext:"dark matter detection" - search for exact phrase in paper text
- fulltext:WIMP AND t:direct - combine full-text with title search
- ft:"effective field theory" - short-form equivalent of fulltext:

Common search operators:
- a: author (e.g., "a:guo, feng-kun" or "a:Feng.Kun.Guo.1")
- fa: first author (e.g., "fa:witten")
- t: title (e.g., "t:pentaquark")
- fulltext: (or "ft:") full-text search (e.g., "fulltext:lattice QCD")
- topcite: citation count (e.g., "topcite:250+" for >=250 citations)
- authorcount: author count (e.g., "authorcount:1->10" for 1-10 authors)
- date: date range (e.g., "date:2020->2024")
- j: journal (e.g., "j:Phys.Rev.D")
- eprint: arXiv ID (e.g., "eprint:2301.12345")
- primarch: primary arXiv category (e.g., "primarch:hep-ph", "primarch:hep-th")
- cn: collaboration (e.g., "cn:LHCb")
- aff: affiliation (e.g., "aff:CERN")
- tc: document type (p=published, c=conference, r=review, t=thesis)

Review paper handling via \`review_mode\`:
- mixed (default): keep result order. The total is the upstream count. The review field reports local retained and excluded counts. Metadata is diagnostic only and cannot exclude a paper.
- exclude: remove only explicitly classified review papers; uncertain cases stay visible
- deprioritize/separate: move explicit review papers to the end and keep uncertain cases in the main set

File export: with output_dir (requires project_root), up to max_results records (default 10000, at most 10000; pages of size, default 1000) are written into that directory inside the project (same as hep_inspire_search_export) and the call returns project-relative paths instead of the records. A call never replaces an existing file. Pass refresh to bypass caches, or reuse the returned replay object with the same export parameters and a new output_dir to read a verified snapshot offline.

Example combined query: "a:Feng.Kun.Guo.1 topcite:250+ authorcount:1->10"`,
    zodSchema: InspireSearchToolSchema,
    handler: async (params, ctx) => {
      const raw = ctx.rawArgs ?? {};
      const pageProvided = Object.prototype.hasOwnProperty.call(raw, 'page');
      const maxResultsProvided = Object.prototype.hasOwnProperty.call(raw, 'max_results');
      const effectivePageSize = maxResultsProvided ? Math.min(params.size, params.max_results) : params.size;

      if (params.output_dir === undefined) {
        const exportOnly = ['output_format', 'artifact_name', 'meta_artifact_name', 'replay'].filter(key => Object.prototype.hasOwnProperty.call(raw, key));
        if (exportOnly.length > 0) {
          throw invalidParams('output_format, artifact_name, meta_artifact_name and replay apply only to a file export; pass output_dir (with project_root) or drop them', {
            export_only_params: exportOnly,
          });
        }
      }

      if (params.output_dir !== undefined) {
        // The export writes every record up to max_results into files and
        // returns paths as JSON, so paging, review ordering and Markdown
        // rendering do not apply; naming them is refused rather than silently
        // ignored.
        const inapplicable = ['page', 'review_mode'].filter(key => Object.prototype.hasOwnProperty.call(raw, key));
        if (Object.prototype.hasOwnProperty.call(raw, 'format') && raw.format !== 'json') inapplicable.push('format');
        if (inapplicable.length > 0) {
          throw invalidParams('inspire_search with output_dir exports to files; page, review_mode and Markdown format do not apply', {
            inapplicable_params: inapplicable,
          });
        }
        if (maxResultsProvided && params.max_results > 10_000) {
          throw invalidParams('a file export takes at most max_results=10000', { max_results: params.max_results });
        }
        const sizeProvided = Object.prototype.hasOwnProperty.call(raw, 'size');
        return hepInspireSearchExport({
          output_dir: params.output_dir,
          refresh: params.refresh,
          replay: params.replay,
          query: params.query,
          max_results: params.max_results,
          output_format: params.output_format,
          artifact_name: params.artifact_name,
          meta_artifact_name: params.meta_artifact_name,
          size: params.size,
          sort: params.sort,
          budget_hints: {
            size_provided: sizeProvided,
            max_results_provided: maxResultsProvided,
          },
        });
      }

      const query = preprocessQuery(params.query);
      const result = maxResultsProvided && !pageProvided && params.max_results > effectivePageSize
        ? await api.searchAll(query, {
            sort: params.sort,
            size: effectivePageSize,
            ...(params.refresh ? { refresh: true } : {}),
            max_results: params.max_results,
          })
        : await api.search(query, {
            sort: params.sort,
            size: effectivePageSize,
            ...(params.refresh ? { refresh: true } : {}),
            page: params.page,
          });

      const final = await applyReviewMode(result, params.review_mode);
      return withNextActions(final, discoveryNextActions(final.papers));
    },
  },
  {
    name: INSPIRE_SEARCH_NEXT,
    title: 'INSPIRE next results page',
    tier: 'core',
    exposure: 'standard',
    description:
      'Follow an INSPIRE `next_url` returned by `inspire_search` with strict same-origin checks (network; avoids arbitrary URL fetch).',
    zodSchema: InspireSearchNextToolSchema,
    handler: async params => {
      const result = await api.searchByUrl(params.next_url, { max_page_size: 1000 });

      return applyReviewMode(result, params.review_mode);
    },
  },
  {
    name: INSPIRE_LITERATURE,
    title: 'INSPIRE literature lookup',
    tier: 'consolidated',
    exposure: 'standard',
    description: `Unified INSPIRE literature access tool (network). Use identifiers supplied by the caller or found in a source or catalog record. If only the paper's subject or bibliographic details are known, use inspire_search first. Match the title and authors or collaboration before copying an identifier from the result.

Modes + required args:
- get_paper: { recid } only. Do not pass size, page, or options.
- get_references: { recid, size? }. Returns papers, returned_count, unresolved_count (returned entries without a resolved record number) and truncated_by_limit.
- lookup_by_id: { identifier } only. Do not pass size, sort, page, or options; accidental size is ignored. identifier can be a recid, DOI (10.x), or arXiv id; tool auto-routes
- get_citations: { recid, size?, sort? } // IMPORTANT: use recid (not identifier); use size (not options.limit)
- search_affiliation: { affiliation, size?, sort? }
- get_bibtex: { recids }
- get_author: { identifier } only. Do not pass size, sort, page, or options; accidental size is ignored. identifier can be INSPIRE BAI (e.g. Ann.Example.1), an author record id (digit string) or author-page URL, ORCID, or a name ("First Last" or "Last, First"; given names may be typed as initials or shortened to the first one, the family name must be the record's whole family name, and a comma states it; a name without a comma is also read family name first, as East Asian names often are, and the records under both readings are listed; the name is also asked with accents left open and of the record's name variants, as INSPIRE documents them, so that a record stored with other accents or under another spelling in use is not missed). Returns \`resolved: true\` with \`bai\` for one record, or \`ambiguous: true\` with \`candidates\` (affiliation, advisors, paper_count; at most 20 are listed and \`omitted_candidates\` says how many more) and no \`bai\` when several authors share the name or the search was cut off at its record cap.
- get_author_papers: { identifier, size?, sort? } // lists the literature signed with one author's BAI; a name is accepted only when it matches exactly one author

Examples:
- get_paper: \`{ mode: "get_paper", recid: 854586 }\`
- lookup_by_id: \`{ mode: "lookup_by_id", identifier: "2109.01038" }\`
- get_citations: \`{ mode: "get_citations", recid: "854586", size: 10, sort: "mostcited" }\`
- get_author: \`{ mode: "get_author", identifier: "Ann.Example.1" }\` or \`{ mode: "get_author", identifier: "https://inspirehep.net/authors/123456" }\`
- get_author_papers: \`{ mode: "get_author_papers", identifier: "Ann.Example.1", size: 25 }\`

Tip: For an author's publication list, use get_author then get_author_papers; the arXiv API has no author disambiguation.`,
    zodSchema: InspireLiteratureToolSchema,
    handler: async params => {
      switch (params.mode) {
        case 'get_paper':
          return api.getPaperExplained(params.recid!);
        case 'get_references': {
          const page = await api.getReferencePage(params.recid!, params.size);
          return {
            ...page,
            returned_count: page.papers.length,
            unresolved_count: page.papers.filter(p => !p.recid).length,
          };
        }
        case 'lookup_by_id': {
          const identifier = String(params.identifier!);
          if (/^\d+$/.test(identifier)) return api.getPaperExplained(identifier.replace(/^0+/, ''));
          if (/^(?:10\.|doi:|https?:\/\/(?:dx\.)?doi\.org\/)/i.test(identifier)) return api.getByDoi(identifier);
          return api.getByArxiv(identifier);
        }
        case 'get_citations':
          return api.getCitations(params.recid!, { sort: params.sort, size: params.size ?? 25 });
        case 'search_affiliation':
          return api.search(`aff:${params.affiliation!}`, { sort: params.sort, size: params.size ?? 25 });
        case 'get_bibtex':
          return api.getBibtex(params.recids!);
        case 'get_author':
          return api.getAuthor(params.identifier!);
        case 'get_author_papers':
          return api.getAuthorPapers(params.identifier!, { size: params.size, sort: params.sort });
        default:
          throw new Error(`Unknown inspire_literature mode: ${String((params as { mode?: unknown }).mode)}`);
      }
    },
  },
  {
    name: INSPIRE_RESOLVE_CITEKEY,
    title: 'Resolve INSPIRE citekeys',
    tier: 'consolidated',
    exposure: 'standard',
    description:
      'Resolve INSPIRE BibTeX citekey + BibTeX + canonical links for recid(s) (network). Returns {results:[{recid,citekey,bibtex,links:{inspire,doi?,arxiv?}}]}.',
    zodSchema: InspireResolveCitekeyToolSchema,
    handler: async params => {
      const rawRecids = [
        ...(Array.isArray(params.recids) ? params.recids : []),
        ...(typeof params.recid === 'string' ? [params.recid] : []),
      ]
        .map(r => String(r).trim())
        .filter(r => r.length > 0);

      const uniqueRecids = Array.from(new Set(rawRecids));

      const [papers, bulkBibtex] = await Promise.all([api.batchGetPapers(uniqueRecids), api.getBibtex(uniqueRecids)]);
      const paperByRecid = new Map(papers.map(p => [p.recid, p]));

      const bibtexByCitekey = new Map<string, string>();
      {
        const cleaned = String(bulkBibtex ?? '')
          .replace(/^\uFEFF/, '')
          .replace(/\r\n/g, '\n')
          .replace(/\r/g, '\n')
          .trim();
        const re = /^\s*@/gm;
        const starts: number[] = [];
        let m: RegExpExecArray | null;
        while ((m = re.exec(cleaned)) !== null) {
          starts.push(m.index);
        }
        for (let i = 0; i < starts.length; i += 1) {
          const start = starts[i]!;
          const end = i + 1 < starts.length ? starts[i + 1]! : cleaned.length;
          const block = cleaned.slice(start, end).trim();
          if (!block) continue;
          const key = extractKeyFromBibtex(block);
          if (!key) continue;
          if (!bibtexByCitekey.has(key)) {
            bibtexByCitekey.set(key, block);
          }
        }
      }

      const results: Array<{
        recid: string;
        citekey: string;
        bibtex: string;
        links: { inspire: string; doi?: string; arxiv?: string };
      }> = [];

      for (const recid of uniqueRecids) {
        const links: { inspire: string; doi?: string; arxiv?: string } = {
          inspire: `https://inspirehep.net/literature/${recid}`,
        };

        const paper = paperByRecid.get(recid);
        if (paper?.doi_url) links.doi = paper.doi_url;
        if (paper?.arxiv_url) links.arxiv = paper.arxiv_url;

        const expectedTexkey = typeof paper?.texkey === 'string' ? paper.texkey.trim() : '';

        const bibtexFromBulk = expectedTexkey ? bibtexByCitekey.get(expectedTexkey) : undefined;
        if (bibtexFromBulk) {
          const extracted = extractKeyFromBibtex(bibtexFromBulk);
          if (!extracted) {
            throw invalidParams(`Could not extract BibTeX entry key for citekey=${expectedTexkey}`, {
              recid,
              citekey: expectedTexkey,
              bibtex_preview: bibtexFromBulk.slice(0, 240),
            });
          }
          if (extracted !== expectedTexkey) {
            throw invalidParams(`BibTeX entry key mismatch for recid=${recid}`, {
              recid,
              expected_citekey: expectedTexkey,
              extracted_citekey: extracted,
              bibtex_preview: bibtexFromBulk.slice(0, 240),
            });
          }
          results.push({ recid, citekey: expectedTexkey, bibtex: bibtexFromBulk, links });
          continue;
        }

        const bibtex = String(await api.getBibtex([recid])).trim();
        const citekey = extractKeyFromBibtex(bibtex);
        if (!citekey) {
          throw invalidParams(`Could not extract BibTeX entry key for recid=${recid}`, {
            recid,
            bibtex_preview: bibtex.slice(0, 240),
          });
        }
        if (expectedTexkey && citekey !== expectedTexkey) {
          throw invalidParams(`INSPIRE texkey mismatch for recid=${recid}`, {
            recid,
            expected_citekey: expectedTexkey,
            extracted_citekey: citekey,
          });
        }

        results.push({ recid, citekey, bibtex, links });
      }

      return { results };
    },
  },
];
