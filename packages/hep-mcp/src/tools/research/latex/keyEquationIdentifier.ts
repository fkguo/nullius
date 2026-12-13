import type {
  CreateMessageRequestParamsBase,
  CreateMessageResult,
} from '@modelcontextprotocol/sdk/types.js';
import { latexParser } from 'latex-utensils';
import { buildToolSamplingMetadata } from '../../../core/sampling-metadata.js';
import { extractSamplingText } from '../../../core/semantics/samplingUtils.js';
import { extractEquationOccurrences, type EquationOccurrence } from './equationExtractor.js';
import {
  buildKeyEquationAssessmentPrompt,
  hashKeyEquationRequest,
  parseKeyEquationSamplingResponse,
  type KeyEquationImportanceBand,
  type KeyEquationSelectionStatus,
} from './keyEquationSampling.js';
import type { LatexAst, LatexNode } from './parser.js';
import { extractAbstract, extractText } from './sectionExtractor.js';
import { sha256Hex, type SemanticAssessmentProvenance } from '../semantic/semanticProvenance.js';

const IMPORTANCE_HINTS = [
  'key result', 'main result', 'central result', 'principal result',
  'key equation', 'main equation', 'central equation', 'fundamental equation',
  'important', 'crucial', 'essential', 'primary',
  'master equation', 'defining equation', 'basic equation',
  'our result', 'final result', 'main finding',
];
const KEY_SECTIONS = ['abstract', 'summary', 'conclusion', 'conclusions', 'results', 'discussion'];
const SECTION_COMMANDS = new Set(['section', 'subsection', 'subsubsection', 'chapter']);
export const DEEP_ANALYZE_INTERNAL_TOOL_NAME = 'inspire_deep_analyze_internal' as const;

export interface KeyEquation extends EquationOccurrence {
  /** Hash of untruncated candidate data. Only dispatched messages have provenance.input_hash. */
  candidate_hash: string;
  selection_status: KeyEquationSelectionStatus;
  importance_band?: KeyEquationImportanceBand;
  importance_score: number;
  confidence: number;
  reference_count: number;
  section?: string;
  in_key_section: boolean;
  context_text?: string;
  context_keywords: string[];
  selection_rationale?: string;
  provenance: SemanticAssessmentProvenance;
}

export interface KeyEquationOptions {
  occurrences?: readonly EquationOccurrence[];
  incomplete_input?: boolean;
  max_equations?: number;
  min_score?: number;
  include_inline?: boolean;
  context_window?: number;
  document_title?: string;
  abstract?: string;
  tool_name?: string;
  createMessage?: (params: CreateMessageRequestParamsBase) => Promise<CreateMessageResult>;
}

type KeyEquationCandidate = {
  equation: EquationOccurrence;
  reference_count: number;
  section?: string;
  in_key_section: boolean;
  context_text?: string;
  context_keywords: string[];
  candidate_priority: number;
  signal_summary: string[];
};

function countReferences(texContent: string): Map<string, number> {
  const refCounts = new Map<string, number>();
  for (const pattern of [/\\ref\{([^}]+)\}/g, /\\eqref\{([^}]+)\}/g, /\\cref\{([^}]+)\}/g, /\\autoref\{([^}]+)\}/g, /\\Cref\{([^}]+)\}/g]) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(texContent)) !== null) {
      for (const label of match[1].split(',').map(v => v.trim()).filter(Boolean)) {
        refCounts.set(label, (refCounts.get(label) ?? 0) + 1);
      }
    }
  }
  return refCounts;
}

function normalizeSectionCommandName(name: string): string {
  return name.replace(/\*+$/, '').toLowerCase();
}

function getNodeStartOffset(node: LatexNode): number | undefined {
  const offset = (node as { location?: { start?: { offset?: number } } }).location?.start?.offset;
  return typeof offset === 'number' ? offset : undefined;
}

/** Index expanded positions once, including repeated visits to the same file. */
function indexSections(nodes: LatexNode[]): (targetOffset?: number) => string | undefined {
  const sections: Array<{ offset: number; title: string }> = [];
  function traverse(nodeList: LatexNode[]): void {
    for (const node of nodeList) {
      if (latexParser.isCommand(node) && SECTION_COMMANDS.has(normalizeSectionCommandName(node.name))) {
        const offset = getNodeStartOffset(node);
        const arg = node.args[0];
        if (offset !== undefined && arg && latexParser.isGroup(arg)) {
          sections.push({ offset, title: extractText(arg.content) });
        }
      }
      if (latexParser.isEnvironment(node) || latexParser.isGroup(node)) traverse(node.content);
    }
  }
  traverse(nodes);
  return targetOffset => {
    if (targetOffset === undefined) return undefined;
    let lo = 0;
    let hi = sections.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sections[mid].offset <= targetOffset) lo = mid + 1;
      else hi = mid;
    }
    return sections[lo - 1]?.title;
  };
}

function findKeywords(text: string): string[] {
  const lower = text.toLowerCase();
  return IMPORTANCE_HINTS.filter(hint => lower.includes(hint));
}

function isKeySection(sectionName?: string): boolean {
  if (!sectionName) return false;
  const lower = sectionName.toLowerCase();
  return KEY_SECTIONS.some(section => lower.includes(section));
}

function extractContext(texContent: string, equation: EquationOccurrence, windowSize: number): string {
  if (!equation.expanded_range) return '';
  const { start, end } = equation.expanded_range;
  const before = texContent.slice(Math.max(0, start - windowSize), start);
  const after = texContent.slice(end, end + windowSize);
  // Keep surrounding formulas intact, including braces and command separators.
  return [before, after].join(' […] ').trim();
}

function deriveCandidatePriority(candidate: Omit<KeyEquationCandidate, 'candidate_priority' | 'signal_summary' | 'equation'>): { score: number; signals: string[] } {
  const signals: string[] = [];
  let score = Math.min(candidate.reference_count, 4) * 3;
  if (candidate.reference_count > 0) signals.push(`ref_count:${candidate.reference_count}`);
  if (candidate.section) signals.push(`section:${candidate.section}`);
  if (candidate.in_key_section) {
    score += 3;
    signals.push('key_section_hint');
  }
  if (candidate.context_keywords.length > 0) {
    score += Math.min(candidate.context_keywords.length, 2) * 2;
    signals.push(`context_keywords:${candidate.context_keywords.slice(0, 2).join('|')}`);
  }
  if (candidate.context_text) signals.push('local_context');
  return { score, signals };
}

function importanceScore(status: KeyEquationSelectionStatus, band?: KeyEquationImportanceBand): number {
  if (status !== 'selected') return 0;
  if (band === 'high') return 90;
  if (band === 'medium') return 60;
  return 35;
}

function unavailableCandidates(
  candidates: KeyEquationCandidate[],
  selectionStatus: KeyEquationSelectionStatus,
  provenanceStatus: SemanticAssessmentProvenance['status'],
  reasonCode: string,
  promptVersion: string,
  candidateHash: string,
  inputHash?: string,
  model?: string,
): KeyEquation[] {
  return candidates.map(candidate => ({
    ...candidate.equation,
    candidate_hash: candidateHash,
    selection_status: selectionStatus,
    importance_score: 0,
    confidence: 0,
    reference_count: candidate.reference_count,
    section: candidate.section,
    in_key_section: candidate.in_key_section,
    context_text: candidate.context_text,
    context_keywords: candidate.context_keywords,
    selection_rationale: reasonCode,
    provenance: {
      backend: inputHash ? 'mcp_sampling' : 'diagnostic',
      status: provenanceStatus,
      reason_code: reasonCode,
      prompt_version: promptVersion,
      ...(inputHash ? { input_hash: inputHash } : {}),
      model,
      signals: candidate.signal_summary,
    },
  }));
}

export async function identifyKeyEquations(
  ast: LatexAst,
  texContent: string,
  options: KeyEquationOptions = {},
): Promise<KeyEquation[]> {
  const {
    max_equations = 10,
    min_score = 20,
    include_inline = false,
    context_window = 300,
    document_title,
    abstract = extractAbstract(ast),
    tool_name = DEEP_ANALYZE_INTERNAL_TOOL_NAME,
    createMessage,
  } = options;
  const promptVersion = 'key_equation_occurrences';
  const equations = options.occurrences ?? extractEquationOccurrences(
    { ast, content: texContent, filePath: 'unknown' },
    { includeInline: include_inline },
  );

  if (!equations.length) return [];
  const sectionAt = indexSections(ast.content);
  const refCounts = countReferences(texContent);
  const rankedCandidates = equations
    .map(equation => {
      const section = sectionAt(equation.expanded_range?.start);
      const contextText = extractContext(texContent, equation, context_window);
      const contextKeywords = findKeywords(contextText);
      const seed = {
        reference_count: equation.label ? (refCounts.get(equation.label) ?? 0) : 0,
        section,
        in_key_section: isKeySection(section),
        context_text: contextText || undefined,
        context_keywords: contextKeywords,
      };
      const derived = deriveCandidatePriority(seed);
      return {
        equation,
        ...seed,
        candidate_priority: derived.score,
        signal_summary: derived.signals,
      };
    })
    .sort((a, b) => b.candidate_priority - a.candidate_priority);

  const candidates = rankedCandidates.slice(0, max_equations);
  const candidateGenerationTruncated = rankedCandidates.length > max_equations;

  if (candidates.length === 0) return [];

  const promptCandidates = candidates.map(candidate => ({
    candidate_key: candidate.equation.candidate_key,
    label: candidate.equation.label,
    latex: candidate.equation.latex,
    reference_count: candidate.reference_count,
    section: candidate.section,
    context_text: candidate.context_text,
    signal_summary: candidate.signal_summary,
  }));
  const candidateHash = sha256Hex(JSON.stringify({
    candidates: promptCandidates,
    candidate_generation_truncated: candidateGenerationTruncated,
  }));
  const unavailable = (reason: string, inputHash?: string) => unavailableCandidates(
    candidates, 'unavailable', 'unavailable', reason, promptVersion, candidateHash, inputHash,
  );
  if (options.incomplete_input) return unavailable('incomplete_input');
  if (candidateGenerationTruncated) return unavailable('candidate_generation_truncated');
  if (candidates.some(candidate => !candidate.equation.expanded_range)) return unavailable('source_location_unavailable');
  const candidateKeys = new Set(promptCandidates.map(candidate => candidate.candidate_key));
  if (candidateKeys.size !== candidates.length) return unavailable('duplicate_candidate_key');
  if (!createMessage) return unavailable('sampling_unavailable');

  const request: CreateMessageRequestParamsBase = {
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: buildKeyEquationAssessmentPrompt({
          prompt_version: promptVersion,
          document_title,
          abstract,
          candidates: promptCandidates,
        }),
      },
    }],
    maxTokens: 900,
    metadata: buildToolSamplingMetadata({
      tool: tool_name,
      module: 'sem11_key_equation_importance',
      promptVersion,
      costClass: 'medium',
    }),
  };
  const inputHash = hashKeyEquationRequest(request.messages, promptVersion);
  let pending: Promise<CreateMessageResult>;
  try {
    pending = createMessage(request);
  } catch {
    // A synchronous capability check failed before handing the request to the transport.
    return unavailable('sampling_unavailable');
  }
  let response: CreateMessageResult;
  try {
    response = await pending;
  } catch {
    return unavailable('sampling_error', inputHash);
  }
  const parsed = parseKeyEquationSamplingResponse(extractSamplingText(response.content), candidateKeys);
  if (!parsed) {
    return unavailableCandidates(candidates, 'unavailable', 'invalid', 'invalid_response', promptVersion, candidateHash, inputHash, response.model);
  }
  if (parsed.overall_status === 'abstained') {
    return unavailableCandidates(candidates, 'abstained', 'abstained', 'model_abstained', promptVersion, candidateHash, inputHash, response.model);
  }

  const evaluations = new Map(parsed.evaluations.map(item => [item.candidate_key, item]));
  return candidates
    .map(candidate => {
      const evaluation = evaluations.get(candidate.equation.candidate_key);
      const selectionStatus = evaluation?.selection_status ?? 'uncertain';
      const importanceBand = evaluation?.importance_band ?? (selectionStatus === 'selected' ? 'medium' : undefined);
      const provenance: SemanticAssessmentProvenance = {
        backend: 'mcp_sampling',
        status: 'applied',
        reason_code: evaluation?.reason_code ?? 'not_selected',
        prompt_version: promptVersion,
        input_hash: inputHash,
        model: response.model,
        signals: candidate.signal_summary,
      };
      return {
        ...candidate.equation,
        candidate_hash: candidateHash,
        selection_status: selectionStatus,
        importance_band: importanceBand,
        importance_score: importanceScore(selectionStatus, importanceBand),
        confidence: evaluation?.confidence ?? 0.25,
        reference_count: candidate.reference_count,
        section: candidate.section,
        in_key_section: candidate.in_key_section,
        context_text: candidate.context_text,
        context_keywords: candidate.context_keywords,
        selection_rationale: evaluation?.reason?.trim() || undefined,
        provenance,
      };
    })
    .filter(eq => eq.selection_status !== 'selected' || eq.importance_score >= min_score)
    .sort((a, b) => {
      const rank = (value: KeyEquationSelectionStatus) => value === 'selected' ? 0 : value === 'uncertain' ? 1 : value === 'abstained' ? 2 : 3;
      return rank(a.selection_status) - rank(b.selection_status)
        || b.importance_score - a.importance_score
        || b.confidence - a.confidence;
    })
    .slice(0, max_equations);
}

export function summarizeKeyEquations(keyEquations: KeyEquation[]): Array<{
  latex: string;
  label?: string;
  importance?: KeyEquationImportanceBand;
  selection_status: KeyEquationSelectionStatus;
  description: string;
}> {
  return keyEquations.map(eq => ({
    latex: eq.latex,
    label: eq.label,
    importance: eq.importance_band,
    selection_status: eq.selection_status,
    description: [
      eq.selection_rationale,
      eq.reference_count > 0 ? `ref×${eq.reference_count}` : null,
      eq.section ? `in ${eq.section}` : null,
    ].filter(Boolean).join('; ') || eq.provenance.reason_code,
  }));
}
