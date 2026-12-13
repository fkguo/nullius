/**
 * LaTeX Bibliography Extractor
 * Extracts bibliography entries from LaTeX AST and .bib files
 * Uses bibtexParser for proper BibTeX parsing
 */

import { normalizeArxivRevision } from '@nullius/arxiv-mcp/tooling';
import { latexParser, bibtexParser } from 'latex-utensils';
import { parseLatex, type LatexAst, type LatexNode, type Locator, type ParsedDocument } from './parser.js';
import { extractDocumentCitations, type Citation } from './citationExtractor.js';
import { extractText } from './sectionExtractor.js';
import { stringifyLatexNodes } from './astStringify.js';
import { createSourceLocatorMapper, nodeToLocator } from './locator.js';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface BibEntry {
  /** Citation key */
  key: string;
  /** Entry type (article, book, inproceedings, etc.) */
  type: string;
  /** Title */
  title?: string;
  /** Authors */
  authors?: string[];
  /** Year */
  year?: string;
  /** Journal */
  journal?: string;
  /** Journal volume (if present in .bib) */
  volume?: string;
  /** Pages/article number (if present in .bib) */
  pages?: string;
  /** DOI */
  doi?: string;
  /** arXiv ID */
  arxiv_id?: string;
  /** INSPIRE recid (if resolvable) */
  inspire_recid?: string;
  /** Raw entry content */
  raw?: string;
  /** Source location (for \bibitem entries) */
  location?: Locator;
}

export interface BibliographySources {
  /** Each cite command is one occurrence. The key list is distinct and excludes nocite. */
  citations: { basis: 'citation_commands'; files: string[]; count: number; keys: string[] };
  printed: {
    basis: 'inline' | 'bbl' | 'unknown';
    count: number | null;
    files: string[];
    reason?: 'missing_list' | 'invalid_list' | 'conflicting_lists' | 'incomplete_input' | 'unmatched_bbl';
  };
  /** All selected .bib files, including entries absent from the printed list. */
  database: {
    basis: 'bibtex' | 'partial' | 'unknown';
    files: string[];
    count: number | null;
    incomplete_files: string[];
  };
}

export interface ExtractedBibliography {
  bibliography_sources: BibliographySources;
  printed: BibEntry[] | null;
  /** Prefer the full library for auditing. Do not count its generated bbl twice. */
  entries: BibEntry[];
  audit_basis: 'database' | 'database_and_inline' | 'bbl' | 'inline' | 'unknown';
}

/**
 * String registry for @string abbreviation expansion
 */
type StringRegistry = Map<string, string>;

/**
 * Common BibTeX month abbreviations
 */
const BUILTIN_STRINGS: StringRegistry = new Map([
  ['jan', 'January'],
  ['feb', 'February'],
  ['mar', 'March'],
  ['apr', 'April'],
  ['may', 'May'],
  ['jun', 'June'],
  ['jul', 'July'],
  ['aug', 'August'],
  ['sep', 'September'],
  ['oct', 'October'],
  ['nov', 'November'],
  ['dec', 'December'],
]);

// ─────────────────────────────────────────────────────────────────────────────
// Helper Functions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Get command argument as text
 */
function getCommandArg(node: LatexNode): string {
  if (!latexParser.isCommand(node)) return '';
  const arg = node.args.find(latexParser.isGroup);
  if (!arg || !latexParser.isGroup(arg)) return '';
  return stringifyLatexNodes(arg.content);
}

/**
 * Parse authors string into array
 */
function parseAuthors(authorsStr: string): string[] {
  if (!authorsStr) return [];
  return authorsStr
    .split(/\s+and\s+/i)
    .map(a => a.trim())
    .filter(a => a.length > 0);
}

/**
 * Extract arXiv ID from eprint field
 */
function extractArxivId(entry: Record<string, string>): string | undefined {
  const eprint = entry.eprint || entry.arxiv;
  return eprint ? normalizeArxivRevision(eprint.trim()) ?? undefined : undefined;
}

/**
 * Extract DOI from entry
 */
function extractDoi(entry: Record<string, string>): string | undefined {
  const doi = entry.doi;
  if (doi) {
    // Clean up DOI
    return doi.replace(/^https?:\/\/doi\.org\//i, '').trim();
  }
  return undefined;
}

/**
 * Parse BibTeX content with @string expansion
 */
function parseBibtex(content: string): { entries: BibEntry[]; complete: boolean } {
  const entries: BibEntry[] = [];

  // REVTEX may inject control-only entries like:
  //   @CONTROL{REVTEX41Control}
  // They are not real citations and should not pollute the citation graph.
  const sanitized = content.replace(/^[ \t]*@CONTROL\s*\{[^{}]*\}\s*$/gim, '');

  try {
    const ast = bibtexParser.parse(sanitized);
    if (!ast.content.length && sanitized.trim()) return { entries: [], complete: false };

    // First pass: collect @string definitions
    const strings: StringRegistry = new Map();
    for (const node of ast.content) {
      if (bibtexParser.isStringEntry(node)) {
        const value = extractFieldValue(node.value, strings);
        strings.set(node.abbreviation.toLowerCase(), value);
      }
    }

    // Second pass: extract entries with string expansion
    for (const node of ast.content) {
      if (bibtexParser.isEntry(node) && node.entryType.toLowerCase() !== 'control') {
        const fields: Record<string, string> = {};

        for (const field of node.content) {
          const value = extractFieldValue(field.value, strings);
          fields[field.name.toLowerCase()] = value;
        }

        const entry: BibEntry = {
          key: node.internalKey || '',
          type: node.entryType.toLowerCase(),
          title: fields.title,
          authors: parseAuthors(fields.author),
          year: fields.year,
          journal: fields.journal || fields.booktitle,
          volume: fields.volume,
          pages: fields.pages || fields.pagination || fields.artid || fields.article_number,
          doi: extractDoi(fields),
          arxiv_id: extractArxivId(fields),
        };

        entries.push(entry);
      }
    }
  } catch {
    // A guessed key from a damaged record is not a basis for an external lookup.
    return { entries: [], complete: false };
  }

  const keyed = entries.filter(entry => entry.key.trim().length > 0);
  return { entries: keyed, complete: keyed.length === entries.length };
}

/**
 * Extract string value from FieldValue with @string expansion
 */
function extractFieldValue(
  value: bibtexParser.FieldValue,
  strings: StringRegistry
): string {
  if (bibtexParser.isTextStringValue(value)) {
    return value.content;
  }
  if (bibtexParser.isNumberValue(value)) {
    return value.content;
  }
  if (bibtexParser.isConcatValue(value)) {
    // Recursively expand each part of the concatenation
    return value.content
      .map((v) => extractFieldValue(v, strings))
      .join('');
  }
  if (bibtexParser.isAbbreviationValue(value)) {
    // Look up abbreviation in registry
    const abbr = value.content.toLowerCase();
    return strings.get(abbr) || BUILTIN_STRINGS.get(abbr) || value.content;
  }
  return '';
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Function
// ─────────────────────────────────────────────────────────────────────────────

function inspectPrintedList(
  ast: LatexAst,
  file: string,
  mapLocation?: (locator: Locator) => Locator,
) {
  const entries: BibEntry[] = [];
  let lists = 0;
  let bibliographyCommands = 0;
  let malformed = false;
  const nocite = new Set<string>();

  function traverse(nodes: LatexNode[]) {
    for (const node of nodes) {
      if (latexParser.isEnvironment(node) && node.name === 'thebibliography') {
        lists++;
        extractBibItems(node.content);
      } else if (latexParser.isEnvironment(node) || latexParser.isGroup(node)) {
        traverse(node.content);
      } else if (latexParser.isCommand(node)) {
        if (node.name === 'bibliography') bibliographyCommands++;
        if (node.name === 'nocite') {
          for (const key of getCommandArg(node).split(',')) nocite.add(key.trim());
        }
      }
    }
  }

  function extractBibItems(nodes: LatexNode[]) {
    let item: LatexNode | undefined;
    let content: LatexNode[] = [];
    function finish() {
      if (!item) return;
      const key = getCommandArg(item).trim();
      if (!key) malformed = true;
      else entries.push(parseBibItem(key, content, item));
    }
    for (const node of nodes) {
      if (latexParser.isCommand(node) && node.name === 'bibitem') {
        finish();
        item = node;
        content = [];
      } else if (item) {
        content.push(node);
      }
    }
    finish();
  }

  function parseBibItem(
    key: string,
    content: LatexNode[],
    bibitemNode: LatexNode
  ): BibEntry {
    const text = extractText(content).trim();

    const entry: BibEntry = {
      key,
      type: 'misc',
      raw: text,
    };

    const location = nodeToLocator(bibitemNode, file);
    entry.location = mapLocation?.(location) ?? location;

    // Try to extract year
    const yearMatch = text.match(/\b(19|20)\d{2}\b/);
    if (yearMatch) entry.year = yearMatch[0];

    // Try to extract arXiv ID
    const arxivMatch = text.match(/\barXiv:\s*(\d{4}\.\d{4,5}(?:v[1-9]\d*)?|[a-z-]+(?:\.[a-z-]+)?\/\d{7}(?:v[1-9]\d*)?)\b/i);
    if (arxivMatch) entry.arxiv_id = arxivMatch[1];

    // Try to extract DOI
    const doiMatch = text.match(/10\.\d{4,}\/[^\s,]+/);
    if (doiMatch) entry.doi = doiMatch[0];

    return entry;
  }

  traverse(ast.content);
  return { lists, bibliographyCommands, nocite, entries, malformed };
}

/** The compiled job must correspond to this main file, not another paper in the source set. */
function printedBibliography(doc: ParsedDocument, citedKeys: string[]): {
  printed: BibEntry[] | null; source: BibliographySources['printed'];
} {
  const unknown = (reason: BibliographySources['printed']['reason'], files: string[] = []) => ({
    printed: null,
    source: { basis: 'unknown' as const, count: null, files, reason },
  });
  const inline = inspectPrintedList(doc.ast, doc.filePath, doc.sourceMap && doc.sourceFiles
    ? createSourceLocatorMapper(doc.sourceMap, file => doc.sourceFiles!.get(file)!)
    : undefined);
  if (doc.unresolvedIncludes?.length) return unknown('incomplete_input');
  if (inline.lists) {
    const files = [...new Set(inline.entries.map(e => e.location!.file))];
    if (inline.bibliographyCommands) return unknown('conflicting_lists', files);
    if (inline.malformed || !inline.entries.length) return unknown('invalid_list', files);
    return {
      printed: inline.entries,
      source: {
        basis: files.every(f => f.endsWith('.bbl')) ? 'bbl' : 'inline',
        count: inline.entries.length, files,
      },
    };
  }
  const bbl = doc.filePath.replace(/\.[^./\\]+$/, '') + '.bbl';
  const text = doc.sourceFiles?.get(bbl);
  if (!inline.bibliographyCommands || text === undefined) return unknown('missing_list');
  if (inline.bibliographyCommands !== 1) return unknown('conflicting_lists', [bbl]);
  try {
    const list = inspectPrintedList(parseLatex(text, { skipPreprocess: true }), bbl);
    if (!list.lists || list.malformed || !list.entries.length) return unknown('invalid_list', [bbl]);
    const keys = new Set(list.entries.map(e => e.key));
    // A same-stem bbl may be stale. Never substitute a filtered database for it.
    const requested = new Set([...citedKeys, ...inline.nocite]);
    if (keys.size !== list.entries.length ||
        [...requested].some(k => k !== '*' && !keys.has(k)) ||
        (!requested.has('*') && [...keys].some(k => !requested.has(k)))) {
      return unknown('unmatched_bbl', [bbl]);
    }
    return {
      printed: list.entries,
      source: { basis: 'bbl', count: list.entries.length, files: [bbl] },
    };
  } catch {
    return unknown('invalid_list', [bbl]);
  }
}

/** Keep source citations, the evidenced printed list, and the selected library distinct. */
export function extractBibliography(
  doc: ParsedDocument,
  citations: Citation[] = extractDocumentCitations(doc, 0),
): ExtractedBibliography {
  const keys = [...new Set(citations.flatMap(c => c.keys))];
  const { printed, source } = printedBibliography(doc, keys);
  const databaseFiles = [...(doc.sourceFiles?.keys() ?? [])].filter(file => /\.bib$/i.test(file)).sort();
  const database: BibEntry[] = [];
  const incomplete: string[] = [];
  for (const file of databaseFiles) {
    const parsed = parseBibtex(doc.sourceFiles!.get(file)!);
    if (!parsed.complete) incomplete.push(file);
    for (const entry of parsed.entries) database.push(entry);
  }
  const hasLibrary = databaseFiles.length > 0;
  const bibliography_sources: BibliographySources = {
    citations: {
      basis: 'citation_commands', count: citations.length, keys,
      files: [...new Set(citations.flatMap(c => c.location?.file ? [c.location.file] : []))],
    },
    printed: source,
    database: {
      basis: !hasLibrary ? 'unknown' : incomplete.length ? 'partial' : 'bibtex',
      count: hasLibrary && !incomplete.length ? database.length : null,
      files: databaseFiles, incomplete_files: incomplete,
    },
  };
  const manual = source.basis === 'inline';
  return {
    bibliography_sources,
    printed,
    entries: hasLibrary && !manual ? database : database.concat(printed ?? []),
    audit_basis: !hasLibrary ? source.basis : manual ? 'database_and_inline' : 'database',
  };
}
