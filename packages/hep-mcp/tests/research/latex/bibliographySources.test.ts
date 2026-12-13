import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const loadLatexSource = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/arxivCompat.js', () => ({ loadLatexSource }));
import { parseLatexContent } from '../../../src/tools/research/parseLatexContent.js';
import { extractBibliography } from '../../../src/tools/research/extractBibliography.js';
import { validateBibliography } from '../../../src/tools/research/validateBibliography.js';

const temporary: string[] = [];
afterEach(() => {
  while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
  vi.resetAllMocks();
});

const identifier = '2501.00001v2';
const refs = '@article{used,title={A},doi={10.1000/abc}}\n@article{other,title={B}}';
const bibliography = (extra = '') => `\\begin{thebibliography}{2}
\\bibitem[Author(2024)]{used} Used reference.
` + extra + '\n\\end{thebibliography}';
function fixture(body: string, extra: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bibliography-sources-'));
  temporary.push(root);
  const main = path.join(root, 'main.tex');
  const files = new Map([[main, '\\documentclass{article}\n\\begin{document}\n\\cite{used}\n'
    + body + '\n\\end{document}']]);
  for (const [file, value] of Object.entries(extra)) files.set(path.join(root, file), value);
  for (const [file, value] of files) fs.writeFileSync(file, value);
  const content = {
    success: true, source_type: 'latex', main_tex: main, arxiv_id: identifier,
    manifest_sha256: 'a'.repeat(64), manifest_path: path.join(root, 'manifest.json'),
    resolved_arxiv_id: identifier, sha256: 'b'.repeat(64),
  };
  loadLatexSource.mockResolvedValue({ content, files });
  return { content, files, main, root };
}

describe('body citations, printed list evidence, and bibliography databases', () => {
  it.each([
    ['cited', '', bibliography(), 1],
    ['nocite', '\\nocite{other}', bibliography('\\bibitem{other} Other reference.'), 2],
    ['nocite-all', '\\nocite{*}', bibliography('\\bibitem{other} Other reference.'), 2],
    ['missing-key', '\\nocite{other}', bibliography(), null],
    ['stale-extra-key', '', bibliography('\\bibitem{other} Other reference.'), null],
    ['absent', '', undefined, null],
    ['unreadable', '', 'not a list', null],
  ] as const)('keeps full-library checks distinct from %s', async (_, prefix, bbl, printedCount) => {
    const { content, root } = fixture(prefix + '\\bibliography{refs}', {
      'refs.bib': refs, 'unrelated.bbl': bibliography(),
      ...(bbl ? { 'main.bbl': bbl } : {}),
    });
    const parsed = await parseLatexContent({ identifier, components: ['citations', 'bibliography'] });
    expect(parsed.citations?.map(c => c.keys)).toEqual([['used']]);
    expect(parsed.summary.counts.bibliography).toBe(printedCount);
    expect(parsed.bibliography?.map(e => e.key) ?? null).toEqual(
      printedCount === null ? null : printedCount === 1 ? ['used'] : ['used', 'other']
    );
    expect(parsed.bibliography_sources).toMatchObject({
      citations: { count: 1, keys: ['used'], files: [content.main_tex] },
      printed: { count: printedCount, basis: printedCount === null ? 'unknown' : 'bbl' },
      database: { count: 2, files: [path.join(root, 'refs.bib')] },
    });
    if (printedCount !== null) {
      expect(parsed.bibliography?.[0].location?.file).toBe(path.join(root, 'main.bbl'));
    }
    const audit = await validateBibliography({
      identifier, scope: 'all', manifest_sha256: content.manifest_sha256, source_output_dir: 'selected',
    });
    expect(loadLatexSource).toHaveBeenLastCalledWith(expect.objectContaining({
      identifier, manifest_sha256: content.manifest_sha256, source_output_dir: 'selected',
    }));
    expect(audit.bibliography_sources).toEqual(parsed.bibliography_sources);
    expect(audit.usability.checked_entries).toBe(2);
    expect(audit.usability.warnings.map(w => w.key)).toEqual(['other']);
    expect(audit.manifest_sha256).toBe(content.manifest_sha256);
    expect(audit.source_sha256).toBe(content.sha256);
  });

  it('uses only selected embedded items and excludes bibliography-internal citations', async () => {
    const { root } = fixture('\\input{list}', {
      'list.tex': bibliography('\\cite{not-in-body}'), 'main.bbl': bibliography('\\bibitem{other} Other.'),
    });
    const parsed = await parseLatexContent({ identifier, components: ['citations', 'bibliography'] });
    expect(parsed.citations?.[0].keys).toEqual(['used']);
    expect(parsed.citations).toHaveLength(1);
    expect(parsed.bibliography_sources).toMatchObject({
      printed: { basis: 'inline', count: 1, files: [path.join(root, 'list.tex')] },
      database: { count: null, files: [] },
    });
    expect(parsed.bibliography?.[0].location).toMatchObject({ file: path.join(root, 'list.tex'), line: 2 });
    const audit = await validateBibliography({ identifier, scope: 'all' });
    expect(audit.usability.checked_entries).toBe(1);
  });

  it('does not fabricate a shorter equation by dropping both conditional branches', async () => {
    const source = '\\[f=1\\ifnum 1=1 +2\\else +3\\fi\\]';
    fixture(source, {});
    const createMessage = vi.fn();
    const parsed = await parseLatexContent({
      identifier, components: ['equations'], _mcp: { createMessage }, options: { include_key_equations: true },
    });
    expect(parsed.metadata.unresolved_includes[0].reason).toBe('conditional');
    expect(parsed.equations?.[0].latex).toBe(source);
    expect(createMessage).not.toHaveBeenCalled();
  });

  it('preserves explicit eprint revisions without matching the prefix of an invalid ID', async () => {
    fixture('\\bibliography{refs}', { 'refs.bib':
      '@article{old,eprint={hep-th/9701234v2}}\n@article{bad,eprint={2301.012345}}' });
    const { entries } = await extractBibliography({ identifier });
    expect(entries.map(e => e.arxiv_id)).toEqual(['hep-th/9701234v2', undefined]);
  });

  it('retains available equations but withholds whole-paper selection if input is missing', async () => {
    fixture('\\section{Results}95\\% of A\\&B.\\[p(q+r)=1\\]\\input{missing}', {});
    const createMessage = vi.fn();
    const parsed = await parseLatexContent({
      identifier, components: ['equations', 'sections'], _mcp: { createMessage },
      options: { include_key_equations: true, include_section_content: true },
    });
    expect(createMessage).not.toHaveBeenCalled();
    expect(parsed.key_equations?.[0]).toMatchObject({ selection_status: 'unavailable', reason_code: 'incomplete_input' });
    expect(parsed.equations?.[0].latex).toBe('p(q+r)=1');
    expect(parsed.sections?.[0].content).toContain('95% of A&B');
  });

  it('applies zero to the usability audit as well as optional INSPIRE lookups', async () => {
    fixture('\\bibliography{refs}', { 'refs.bib': refs });
    const audit = await validateBibliography({ identifier, scope: 'all', max_entries: 0 });
    expect(audit.usability.checked_entries).toBe(0);
    expect(audit.bibliography_sources.database.count).toBe(2);
  });

  it('labels incomplete inputs and partial library recovery, without claiming a size', async () => {
    const { root } = fixture('\\input{missing}\\bibliography{refs}', {
      'refs.bib': refs, 'broken.bib': '@article{incomplete,title={oops}', 'main.bbl': bibliography(),
    });
    const audit = await validateBibliography({ identifier, scope: 'all' });
    expect(audit.audit_basis).toBe('database');
    expect(audit.usability.checked_entries).toBe(2);
    expect(audit.unresolved_includes[0]).toMatchObject({ reason: 'missing', command: '\\input{missing}' });
    expect(audit.bibliography_sources).toMatchObject({
      printed: { basis: 'unknown', count: null, reason: 'incomplete_input' },
      database: { basis: 'partial', count: null, incomplete_files: [path.join(root, 'broken.bib')] },
    });
  });

  it.each([
    ['% \\input{draft}', 1],
    ['\\verb|\\input{draft}|', 1],
    ['10\\% \\input{draft}', 2],
    ['\\input{draft}\\input{draft}', 3],
  ] as const)('only presents active occurrences for selection: %s', async (command, count) => {
    const { root } = fixture('\\begin{equation}u=1\\end{equation}\n' + command + '\n\\bibliography{refs}', {
      'draft.tex': '\\begin{equation}v=7\\end{equation}', 'refs.bib': refs, 'main.bbl': bibliography(),
    });
    // The already selected bytes must also govern downstream semantic sampling.
    fs.writeFileSync(path.join(root, 'draft.tex'), '\\begin{equation}w=9\\end{equation}');
    let candidates: { candidate_key: string; latex: string }[] = [];
    const parsed = await parseLatexContent({
      identifier, components: ['equations', 'bibliography'],
      _mcp: { createMessage: async request => {
        const block = request.messages[0].content;
        if (Array.isArray(block) || block.type !== 'text') throw new Error('Expected text prompt');
        candidates = JSON.parse(block.text.split('CANDIDATES:\n').at(-1)!);
        const chosen = candidates.filter(c => c.latex === 'v=7').at(-1);
        const reply = chosen ? {
          overall_status: 'selected',
          evaluations: [{
            candidate_key: chosen.candidate_key, selection_status: 'selected',
            importance_band: 'high', confidence: 1, reason_code: 'reported',
          }],
        } : { overall_status: 'abstained', evaluations: [] };
        return { model: 'fixture', role: 'assistant', content: { type: 'text', text: JSON.stringify(reply) } };
      } },
    });
    expect(parsed.summary.counts).toMatchObject({
      equations: count, bibliography: 1, selected_key_equations: count === 1 ? 0 : 1,
    });
    expect(candidates.map(c => c.latex)).toEqual(['u=1', ...Array(count - 1).fill('v=7')]);
    expect(new Set(candidates.map(c => c.candidate_key)).size).toBe(count);
    const selected = parsed.key_equations!.filter(c => c.selection_status === 'selected');
    expect(selected.map(c => c.occurrence)).toEqual(count === 1 ? [] : [count - 1]);
    expect(parsed.bibliography_sources?.citations.count).toBe(1);
  });

  it('retains distinct keys that would collide if underscores were stripped', async () => {
    fixture('\\cite{group_a,groupa}\\bibliography{refs}', {
      'main.bbl': bibliography('\\bibitem{group_a} A.\\bibitem{groupa} B.'),
    });
    const parsed = await parseLatexContent({ identifier, components: ['citations', 'bibliography'] });
    expect(parsed.bibliography_sources?.citations.keys).toEqual(['used', 'group_a', 'groupa']);
    expect(parsed.bibliography?.map(e => e.key)).toEqual(['used', 'group_a', 'groupa']);
    const audit = await validateBibliography({ identifier, scope: 'all' });
    expect(audit.audit_basis).toBe('bbl');
    expect(audit.usability.checked_entries).toBe(3);
  });

  it('does not treat a leftover bbl with no active bibliography command as a printed list', async () => {
    fixture('% \\bibliography{refs}', { 'main.bbl': bibliography() });
    const audit = await validateBibliography({ identifier, scope: 'all' });
    expect(audit.audit_basis).toBe('unknown');
    expect(audit.bibliography_sources.printed.count).toBeNull();
    expect(audit.usability.checked_entries).toBe(0);
  });

  it('maps repeated child citations and counts commands and unique keys separately', async () => {
    const { root } = fixture('\\input{a}\\input{a}', { 'a.tex': '\\footnote{\\cite{used,other}}' });
    const parsed = await parseLatexContent({ identifier, components: ['citations', 'bibliography'] });
    expect(parsed.bibliography_sources?.citations).toMatchObject({ count: 3, keys: ['used', 'other'] });
    const child = parsed.citations!.slice(1);
    expect(child[0].location).toMatchObject({ file: path.join(root, 'a.tex'), offset: 10 });
    expect(child[0].merged_offset).toBeLessThan(child[1].merged_offset!);
  });

  it('does not infer a printed list from an unselected bbl or audit unselected files', async () => {
    const { root } = fixture('\\bibliography{refs}', { 'refs.bib': refs });
    fs.writeFileSync(path.join(root, 'main.bbl'), bibliography());
    fs.writeFileSync(path.join(root, 'extra.bib'), '@article{extra,title={C}}');
    const audit = await extractBibliography({ identifier });
    expect(audit.entries.map(e => e.key)).toEqual(['used', 'other']);
    expect(audit.bibliography_sources.printed.count).toBeNull();
  });
});
