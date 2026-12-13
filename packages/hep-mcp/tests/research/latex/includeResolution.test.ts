import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyzeProjectStructure, extractEquations, mapGlobalOffsetToSource, parseTexFile,
  resolveAllIncludes, resolveIncludes, type ResolveOptions,
} from '../../../src/tools/research/latex/index.js';

const temporary: string[] = [];

afterEach(() => {
  while (temporary.length) fs.rmSync(temporary.pop()!, { recursive: true, force: true });
});

const child = 'First line.\n\\section{Retired}\n\\begin{equation}v=7\\end{equation}\n';
function project(body: string, files: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tex-includes-'));
  temporary.push(root);
  const main = path.join(root, 'main.tex');
  const source = `\\documentclass{article}
\\begin{document}
\\begin{equation}u=1\\end{equation}
` + body + '\n\\end{document}\n';
  fs.writeFileSync(main, source);
  fs.writeFileSync(path.join(root, 'draft.tex'), child);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, name), content);
  }
  const resolve = (options?: ResolveOptions) => resolveAllIncludes(parseTexFile(main), options);
  return { main, root, source, resolve };
}

describe('TeX inclusion sites', () => {
  it.each([
    ['', 1],
    [String.raw`\lstinline[language=TeX]|\input{draft}|`, 1],
    [String.raw`\begin{comment}\input{draft}\end{comment}`, 1],
    [String.raw`\IfFileExists{draft}{\input{draft}}{}`, 1],
    [String.raw`\includeonly{main}\include{draft}`, 1],
    [String.raw`\includeonly{draft}\include{draft}`, 2],
    [String.raw`\iffalse\input{skip}\else\input{draft}\fi`, 2],
    [String.raw`\newif\ifdraft \ifdraft\input{draft}\fi`, 1],
    ['% \\input{draft}', 1],
    [String.raw`10\% \input{draft}`, 2],
    [String.raw`line\\% \input{draft}`, 1],
    [String.raw`line\\input{draft}`, 1],
    [String.raw`\input {draft}`, 2],
    [String.raw`\input{draft}`, 2],
    [String.raw`\verb*|\input{draft}|`, 1],
    [String.raw`\begin{verbatim}
\input{draft}
\end{verbatim}`, 1],
    [String.raw`\begin{lstlisting}
\input{draft}
\begin{equation}z=2\end{equation}
\end{lstlisting}`, 1],
    [String.raw`\iffalse\input{draft}\fi`, 1],
    [String.raw`\newcommand{\draft}{\input{draft}}`, 1],
  ] as const)('counts active equations for "%s"', (body, expected) => {
    const { main, resolve } = project(body);
    const doc = resolve();
    expect(extractEquations(doc.ast)).toHaveLength(expected);
    expect(extractEquations(resolveIncludes(parseTexFile(main)).ast)).toHaveLength(expected);
    expect(analyzeProjectStructure(main).files).toHaveLength(expected);
    expect(doc.activeContent).toHaveLength(doc.content.length);
    if (expected === 1) expect(doc.content).not.toContain('Retired');
  });

  it('does not truncate at a commented or verbatim document end', () => {
    const { main, source, resolve } = project(String.raw`% \end{document}
\verb|\end{document}|
\begin{equation}w=2\end{equation}`);
    const doc = resolve();
    const eqs = extractEquations(doc.ast);
    expect(eqs).toHaveLength(2);
    expect(mapGlobalOffsetToSource(doc.sourceMap!, eqs[1].location!.offset))
      .toEqual({ file: main, localOffset: source.lastIndexOf('\\begin{equation}') });
  });

  it.each([
    ['\\input{draft}\\input{draft}', {}],
    ['\\input{a}\\input{b}', { 'a.tex': '\\input{draft}', 'b.tex': '\\input{draft}' }],
  ] as const)('separates repeated occurrences in %s', (body, files) => {
    const { root, resolve } = project(body, files);
    const doc = resolve();
    const eqs = extractEquations(doc.ast);
    expect(eqs).toHaveLength(3);
    const offsets = eqs.slice(1).map(eq => eq.location!.offset);
    expect(offsets[0]).toBeLessThan(offsets[1]);
    for (const offset of offsets) {
      expect(mapGlobalOffsetToSource(doc.sourceMap!, offset))
        .toEqual({ file: path.join(root, 'draft.tex'), localOffset: child.indexOf('\\begin') });
    }
    expect(doc.unresolvedIncludes).toEqual([]);
  });

  it('reports cycles, unsupported names, and bounded depth/expansion separately', () => {
    const { resolve } = project(String.raw`\input{a}\input{\draft}\input{draft}`, {
      'a.tex': '\\input{main}',
    });
    const doc = resolve();
    expect(doc.unresolvedIncludes?.map(issue => issue.reason)).toEqual(['cycle', 'dynamic']);
    expect(extractEquations(doc.ast)).toHaveLength(2);
    expect(resolve({ maxDepth: 1 }).unresolvedIncludes?.[0].reason).toBe('depth_limit');
    const repeat = project('\\input{draft}'.repeat(8));
    const bounded = repeat.resolve({ maxExpansions: 2 });
    expect(extractEquations(bounded.ast)).toHaveLength(3);
    expect(bounded.unresolvedIncludes?.[0].reason).toBe('expansion_limit');
    const capped = repeat.resolve({ maxExpandedChars: repeat.source.length + child.length });
    expect(extractEquations(capped.ast)).toHaveLength(2);
    expect(capped.unresolvedIncludes?.[0].reason).toBe('size_limit');
  });

  it('does not confuse a logical equivalence with a conditional', () => {
    const { resolve } = project('\\(a\\iff b\\)\\input{draft}');
    expect(extractEquations(resolve().ast, { includeInline: false })).toHaveLength(2);
  });

  it('keeps ordinary nested inputs relative to the main job and imports relative to the imported directory', () => {
    const { main, root, source } = project('\\input{parts/a}\\import{parts/}{a}');
    const files = new Map([
      [main, source], [path.join(root, 'parts/a.tex'), '\\input{draft}'],
      [path.join(root, 'draft.tex'), '\\[x=1\\]'], [path.join(root, 'parts/draft.tex'), '\\[x=2\\]'],
    ]);
    const doc = resolveAllIncludes(parseTexFile(main, files));
    expect(extractEquations(doc.ast).map(e => e.latex)).toEqual(['u=1', 'x=1', 'x=2']);
  });

  it('never consults the filesystem for children absent from a selected source set', () => {
    const { main, root, source } = project('\\input{draft}\\input{isolated}');
    const files = new Map([[main, source], [path.join(root, 'isolated.tex'), '\\[x=4\\]']]);
    const doc = resolveAllIncludes(parseTexFile(main, files));
    expect(doc.content).not.toContain('Retired');
    expect(doc.content).toContain('x=4');
    expect(doc.unresolvedIncludes?.map(issue => issue.reason)).toEqual(['missing']);
  });
});
