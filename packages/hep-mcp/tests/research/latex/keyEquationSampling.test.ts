import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { CreateMessageRequestParamsBase } from '@modelcontextprotocol/sdk/types.js';
import { parseSamplingMetadata } from '@nullius/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  extractEquationOccurrences, identifyKeyEquations, parseLatex, parseTexFile, resolveAllIncludes,
  type KeyEquationOptions,
} from '../../../src/tools/research/latex/index.js';

import { buildKeyEquationAssessmentPrompt, hashKeyEquationRequest } from '../../../src/tools/research/latex/keyEquationSampling.js';

describe('buildKeyEquationAssessmentPrompt', () => {
  it('truncates oversized prompt fields with a marker', () => {
    const longLatex = 'x'.repeat(1400);
    const longContext = 'c'.repeat(1000);
    const longAbstract = 'a'.repeat(2600);
    const prompt = buildKeyEquationAssessmentPrompt({
      prompt_version: 'test',
      document_title: 'Title',
      abstract: longAbstract,
      candidates: [{
        candidate_key: 'eq:1',
        latex: longLatex,
        reference_count: 2,
        context_text: longContext,
        signal_summary: ['s1', 's2'],
      }],
    });

    expect(prompt).toContain('...[truncated]');
    expect(prompt).not.toContain(longLatex);
    expect(prompt).not.toContain(longContext);
    expect(prompt).not.toContain(longAbstract);
  });
});

type Candidate = { candidate_key: string; label?: string; latex: string; context_text?: string };
const display = '\\begin{equation}x=y\\end{equation}';

async function sample(
  source: string,
  options: KeyEquationOptions = {},
  choose: (candidates: Candidate[]) => string[] = candidates => [candidates[0].candidate_key],
) {
  const messages: CreateMessageRequestParamsBase[] = [];
  let candidates: Candidate[] = [];
  const results = await identifyKeyEquations(parseLatex(source), source, {
    createMessage: async request => {
      messages.push(request);
      const block = request.messages[0].content;
      if (Array.isArray(block) || block.type !== 'text') throw new Error('Expected text prompt');
      candidates = JSON.parse(block.text.split('CANDIDATES:\n').at(-1)!);
      const evaluations = choose(candidates).map(candidate_key => ({
        candidate_key, selection_status: 'selected', confidence: 1,
        importance_band: 'high', reason_code: 'paper_result', reason: 'Reported result',
      }));
      return {
        model: 'fixture', role: 'assistant',
        content: { type: 'text', text: JSON.stringify({ overall_status: 'selected', evaluations }) },
      };
    },
    ...options,
  });
  return { results, messages, candidates };
}

describe('equation occurrence binding', () => {
  it.each(['eq_1', 'eq_2', 'duplicate'])('never distributes one evaluation across two equations (%s)', async label => {
    const first = display.replace('x=y', '\\label{' + label + '}x=y');
    const second = (label === 'duplicate' ? first : display).replace('x=y', 'a=b');
    const { results, candidates } = await sample(first + second);
    expect(new Set(candidates.map(c => c.candidate_key)).size).toBe(2);
    expect(candidates[0].label).toBe(label);
    expect(candidates[0].candidate_key).not.toBe(label);
    expect(results.filter(eq => eq.selection_status === 'selected').map(eq => eq.latex)).toEqual(['x=y']);
    expect(results[1]).toMatchObject({ latex: 'a=b', selection_status: 'uncertain' });
  });

  it.each(['2(a+b)', '\\left(u+v\\right)^2', '\\alpha u+\\eqref{target}', '\\text{unless }x<0'])(
    'sends the equation body with its mathematical grouping and control words intact: %s', async body => {
      const { candidates, results } = await sample(display.replace('x=y', '\\label{main}' + body));
      expect(candidates[0].latex).toBe(body);
      expect(results[0].latex).toBe(body);
      expect(results[0].label).toBe('main');
    },
  );

  it('preserves grouping in bracket, dollar and inline formulas', () => {
    const content = '\\[2(x+y)\\] $$2(a+b)$$ $2(p+q)$ \\(2(c+d)\\)';
    const list = extractEquationOccurrences({ ast: parseLatex(content), content, filePath: 'main.tex' }, { includeInline: true });
    expect(list.map(e => e.latex)).toEqual(['2(x+y)', '2(a+b)', '2(p+q)', '2(c+d)']);
  });

  it('retains neighboring formulas as TeX in context', async () => {
    const adjacent = '\\frac{(1+x)^2}{y}=r';
    const { candidates } = await sample(display + display.replace('x=y', adjacent));
    expect(candidates[0].context_text).toContain(adjacent);
    expect(candidates[0].context_text).not.toContain(' y=r');
  });

  it('keeps a reference inside the equation separate from the author label', async () => {
    const { candidates } = await sample(display.replace('x=y', '\\ref{target}\\label{source}x=y'));
    expect(candidates[0].label).toBe('source');
  });

  it.each(['unknown', 'duplicate'])('rejects an entire reply with one valid and one %s key', async mode => {
    const { results } = await sample(display + display, {}, ([first]) =>
      [first.candidate_key, mode === 'duplicate' ? first.candidate_key : 'not-issued']);
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result).toMatchObject({
        selection_status: 'unavailable',
        provenance: { backend: 'mcp_sampling', status: 'invalid', reason_code: 'invalid_response' },
      });
    }
  });

  it.each([
    ['alpha', 'beta', 'child'], ['beta', 'alpha', 'child'], ['alpha', 'beta', 'other'],
  ])('uses the expanded context for %s then %s with %s', async (first, second, file) => {
    const root = path.resolve('fixture');
    const child = path.join(root, 'child.tex');
    const main = path.join(root, 'main.tex');
    const source = '\\begin{document}\\section{Early}' + first + ' \\input{child}' +
      '.'.repeat(950) + '\\section{Late}' + second + ' \\input{' + file + '}\\end{document}';
    const files = new Map([
      [main, source], [child, 'π\n' + display], [path.join(root, 'other.tex'), 'π\n' + display],
    ]);
    const doc = resolveAllIncludes(parseTexFile(main, files));
    const occurrences = extractEquationOccurrences(doc, { revision: 'revision-a' });
    const { candidates, results } = await sample(doc.activeContent!, { occurrences }, c => [c[1].candidate_key]);
    expect(occurrences).toHaveLength(2);
    expect(occurrences.map(eq => eq.occurrence)).toEqual([1, file === 'child' ? 2 : 1]);
    expect(occurrences[0].candidate_key).not.toBe(occurrences[1].candidate_key);
    expect(occurrences[0].expanded_range!.end).toBeLessThan(occurrences[1].expanded_range!.start);
    for (const [i, eq] of occurrences.entries()) {
      const where = eq.location!;
      expect(where).toMatchObject({ offset: 2, line: 2, file: i === 0 ? child : path.join(root, file + '.tex') });
      expect(files.get(where.file)!.slice(where.offset, where.endOffset)).toBe(display);
      expect(doc.content.slice(eq.expanded_range!.start, eq.expanded_range!.end)).toBe(display);
      expect(candidates[i].context_text).toContain(i === 0 ? first : second);
      expect(candidates[i].context_text).not.toContain(i === 0 ? second : first);
    }
    expect(results[0]).toMatchObject({ section: 'Late', selection_status: 'selected', candidate_key: occurrences[1].candidate_key });
    const revised = extractEquationOccurrences(doc, { revision: 'revision-b' });
    expect(revised[0].candidate_key).not.toBe(occurrences[0].candidate_key);
  });

  it('does not infer source positions from text matches when the mapping is missing', async () => {
    const doc = { ast: parseLatex(display), content: display, filePath: 'main.tex', sourceMap: [] };
    const occurrences = extractEquationOccurrences(doc);
    const { messages, results } = await sample(display, { occurrences });
    expect(messages).toHaveLength(0);
    expect(results[0].location).toBeUndefined();
    expect(results[0].provenance.reason_code).toBe('source_location_unavailable');
    expect(results[0].provenance).not.toHaveProperty('input_hash');
  });
});

describe('equation request provenance', () => {
  it('matches an independent digest of the dispatched messages after truncation and replay', async () => {
    const title = 't'.repeat(410);
    async function capture(source: string, document_title = title) {
      const { messages, results } = await sample(source, { document_title });
      expect(messages).toHaveLength(1);
      const request = messages[0];
      const digest = createHash('sha256').update(JSON.stringify({
        messages: request.messages, prompt_version: parseSamplingMetadata(request.metadata).prompt_version,
      })).digest('hex');
      expect(results[0].provenance.input_hash).toBe(digest);
      expect(results[0].candidate_hash).not.toBe(digest);
      expect(hashKeyEquationRequest(request.messages, 'changed')).not.toBe(digest);
      return { digest, candidate: results[0].candidate_hash };
    }
    const alpha = await capture('alpha ' + display);
    expect(await capture('alpha ' + display)).toEqual(alpha);
    expect(await capture('alpha ' + display, title + 'omitted suffix')).toEqual(alpha);
    expect((await capture('beta ' + display)).digest).not.toBe(alpha.digest);
    expect((await capture('alpha ' + display.replace('x=y', 'x=z'))).digest).not.toBe(alpha.digest);
    const changedTitle = await capture('alpha ' + display, 'new title');
    expect(changedTitle.candidate).toBe(alpha.candidate);
    expect(changedTitle.digest).not.toBe(alpha.digest);
  });

  it('honors a small configured cap without issuing an incomplete assessment', async () => {
    const { messages, results } = await sample(display.repeat(3), { max_equations: 2 });
    expect(messages).toHaveLength(0);
    expect(results).toHaveLength(2);
    expect(results.every(eq => eq.provenance.reason_code === 'candidate_generation_truncated')).toBe(true);
    expect(results.every(eq => !eq.provenance.input_hash)).toBe(true);
  });

  it('distinguishes a lost capability before dispatch from a host refusing the request', async () => {
    const createMessage = vi.fn(() => { throw new Error('Not connected'); });
    const { results } = await sample(display, { createMessage });
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(results[0].provenance.reason_code).toBe('sampling_unavailable');
    expect(results[0].provenance).not.toHaveProperty('input_hash');
    const refused = await sample(display, { createMessage: async () => { throw new Error('Refused'); } });
    expect(refused.results[0].provenance.reason_code).toBe('sampling_error');
    expect(refused.results[0].provenance.input_hash).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('equation source coordinates', () => {
  it('binds to the selected manifest, independent of where the project is stored', () => {
    function key(root: string, manifestSha256: string) {
      const file = path.resolve(root, 'main.tex');
      const doc = resolveAllIncludes(parseTexFile(file, new Map([[file, display]])));
      return extractEquationOccurrences(doc, { revision: 'same-revision', manifestSha256 })[0].candidate_key;
    }
    const original = key('first', 'a'.repeat(64));
    expect(key('moved', 'a'.repeat(64))).toBe(original);
    expect(key('first', 'b'.repeat(64))).not.toBe(original);
  });

  it('keeps extracted text but withholds sampling for an equation spanning separate sources', async () => {
    const file = path.resolve('fixture/main.tex');
    const files = new Map([
      [file, display.replace('x=y', '\\input{body}')],
      [path.resolve('fixture/body.tex'), 'x=y'],
    ]);
    const doc = resolveAllIncludes(parseTexFile(file, files));
    const occurrences = extractEquationOccurrences(doc);
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0].latex).toBe('x=y');
    const { results, messages } = await sample(doc.activeContent!, { occurrences });
    expect(messages).toHaveLength(0);
    expect(results[0].provenance.reason_code).toBe('source_location_unavailable');
  });

  it('does not send disabled input, comments or verbatim text as surrounding context', async () => {
    const file = path.resolve('fixture/main.tex');
    const files = new Map([
      [file, ['% disabled \\input{draft}', '\\verb|draftMarker|', 'activeMarker ' + display].join('\n')],
      [path.resolve('fixture/draft.tex'), 'draftMarker ' + display],
    ]);
    const doc = resolveAllIncludes(parseTexFile(file, files));
    const occurrences = extractEquationOccurrences(doc);
    const { candidates } = await sample(doc.activeContent!, { occurrences });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].context_text).toContain('activeMarker');
    expect(candidates[0].context_text).not.toMatch(/disabled|draft/);
  });
});
