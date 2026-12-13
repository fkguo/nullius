/**
 * LaTeX Multi-File Project Resolver
 * Handles subfiles, standalone, import packages for complex LaTeX projects
 */

import * as fs from 'fs';
import * as path from 'path';
import { readFileWithEncoding } from './parser.js';
import type { SourceMap } from './locator.js';
import { isPathInside } from '../../../data/pathGuard.js';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface ProjectFile {
  /** Absolute file path */
  path: string;
  /** File role in project */
  role: 'main' | 'chapter' | 'section' | 'figure' | 'table' | 'appendix' | 'other';
  /** Include command that referenced this file */
  includeType?: 'input' | 'include' | 'subfile' | 'standalone' | 'import' | 'subimport';
  /** Parent file that includes this one */
  parent?: string;
}

export interface ProjectStructure {
  /** Main .tex file */
  mainFile: string;
  /** All project files */
  files: ProjectFile[];
  /** Detected packages */
  packages: string[];
  /** Project base directory */
  baseDir: string;
}

export interface ResolveOptions {
  /** Maximum recursion depth (default: 10) */
  maxDepth?: number;
  /** Aggregate number and UTF-16 size of visited inputs, counting repeats. */
  maxExpansions?: number;
  maxExpandedChars?: number;
  /** When present, only these exact decoded source bytes may be used. */
  sourceFiles?: ReadonlyMap<string, string>;
  /** Follow subfile includes (default: true) */
  resolveSubfiles?: boolean;
  /** Follow standalone includes (default: true) */
  resolveStandalone?: boolean;
  /** Follow import/subimport (default: true) */
  resolveImport?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper Functions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Detect used packages from LaTeX content
 */
export function detectPackages(content: string): string[] {
  content = maskInactiveTex(content);
  const packages: string[] = [];
  const regex = /\\usepackage(?:\[[^\]]*\])?\{([^}]+)\}/g;
  let match;
  while ((match = regex.exec(content)) !== null) {
    // Handle comma-separated packages
    const pkgs = match[1].split(',').map(p => p.trim());
    packages.push(...pkgs);
  }
  return [...new Set(packages)];
}

/**
 * Infer file role from filename and content
 */
function inferFileRole(filePath: string, content: string): ProjectFile['role'] {
  const basename = path.basename(filePath, '.tex').toLowerCase();

  // Check filename patterns
  if (basename === 'main' || basename === 'paper' || basename === 'article') {
    return 'main';
  }
  if (/^(chapter|chap|ch)\d*/.test(basename)) {
    return 'chapter';
  }
  if (/^(section|sec)\d*/.test(basename)) {
    return 'section';
  }
  if (/^(appendix|app)[a-z]?$/.test(basename)) {
    return 'appendix';
  }
  if (/^(fig|figure)/.test(basename)) {
    return 'figure';
  }
  if (/^(tab|table)/.test(basename)) {
    return 'table';
  }

  // Check content patterns
  if (/\\documentclass/.test(content) && /\\begin\{document\}/.test(content)) {
    return 'main';
  }
  if (/\\chapter\{/.test(content)) {
    return 'chapter';
  }
  // Section file: has \section but no \chapter
  if (/\\section\{/.test(content) && !/\\chapter\{/.test(content)) {
    return 'section';
  }

  return 'other';
}

export interface IncludeIssue {
  file: string;
  offset: number;
  command: string;
  reason: 'conditional' | 'dynamic' | 'disabled' | 'missing' | 'cycle' | 'depth_limit' | 'expansion_limit' | 'size_limit';
}

/** Blanking preserves UTF-16 offsets, line breaks and original-file locators. */
export function blankTex(value: string): string {
  return value.replace(/[^\r\n]/g, ' ');
}

/**
 * Recognize ordinary TeX control words and control symbols before interpreting
 * percent signs or environment delimiters. No macro or catcode execution.
 */
export function maskInactiveTex(
  source: string,
  preserveVerb = false,
  onDynamic?: (offset: number, command: string, reason?: 'conditional') => void,
): string {
  const tokens = /\\(?:[A-Za-z@]+|[\s\S])|%/g;
  const parts: string[] = [];
  let cursor = 0;
  function blank(start: number, end: number) {
    parts.push(source.slice(cursor, start), blankTex(source.slice(start, end)));
    tokens.lastIndex = cursor = end;
  }

  const declaredConditions = new Set<string>();
  const conditional: { value: boolean | undefined; parent: boolean }[] = [];
  let active = true;
  let inactiveStart = 0;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(source))) {
    const token = match[0];
    const start = match.index;
    const next = tokens.lastIndex;
    if (token === '%') {
      const line = /[\r\n]/g;
      line.lastIndex = next;
      const end = line.exec(source)?.index ?? source.length;
      if (active) blank(start, end);
      else tokens.lastIndex = end;
      continue;
    }
    if (token === '\\newif') {
      const decl = /\s*\\if[A-Za-z@]+/y;
      decl.lastIndex = next;
      const control = decl.exec(source);
      if (control) {
        declaredConditions.add(control[0].trim());
        tokens.lastIndex = decl.lastIndex;
      }
      continue;
    }
    // Only primitives or declared conditionals. Ordinary commands such as
    // \iff must never consume the rest of the paper.
    if (declaredConditions.has(token) ||
        /^\\if(?:true|false|defined|csname|x|num|dim|case|cat|odd|eof|[hmv]mode|inner|void|hbox|vbox)?$/.test(token)) {
      const value = token === '\\iftrue' ? true : token === '\\iffalse' ? false : undefined;
      if (active && value === undefined) onDynamic?.(start, token, 'conditional');
      conditional.push({ value, parent: active });
      if (active) {
        if (value === true) blank(start, next);
        else inactiveStart = start;
      }
      active = active && value === true;
      continue;
    }
    if ((token === '\\else' || token === '\\fi') && conditional.length) {
      const top = conditional[conditional.length - 1];
      if (token === '\\fi') conditional.pop();
      const resume = top.parent && (token === '\\fi' || top.value === false);
      if (active && !resume) inactiveStart = start;
      if (resume) blank(active ? start : inactiveStart, next);
      active = resume;
      continue;
    }
    if (!active) {
      if (conditional.at(-1)?.value === undefined && includeTypes.has(token)) onDynamic?.(start, token);
      continue;
    }
    if (token === '\\verb' || token === '\\Verb' || token === '\\lstinline') {
      let pos = next + (source[next] === '*' ? 1 : 0);
      if (token !== '\\verb') {
        const options = /\s*\[[^\]]*\]/y;
        options.lastIndex = pos;
        if (options.exec(source)) pos = options.lastIndex;
      }
      const delimiter = source[pos];
      if (!delimiter) continue;
      let end = pos + 1;
      const closing = token === '\\lstinline' && delimiter === '{' ? '}' : delimiter;
      while (end < source.length && !'\r\n'.includes(source[end]) && source[end] !== closing) end++;
      if (source[end] === closing) end++;
      if (preserveVerb && token === '\\verb') tokens.lastIndex = end;
      else blank(start, end);
      continue;
    }
    if (token === '\\begin') {
      const opaque = /\s*\{(verbatim\*?|Verbatim\*?|BVerbatim|LVerbatim|lstlisting\*?|minted|comment|Comment|COMMENT|filecontents\*?)\}/y;
      opaque.lastIndex = next;
      const env = opaque.exec(source);
      if (env) {
        const close = '\\end{' + env[1] + '}';
        const end = source.indexOf(close, opaque.lastIndex);
        blank(start, end < 0 ? source.length : end + close.length);
      }
    }
    if (token === '\\end') {
      const docEnd = /\s*\{\s*document\s*\}/y;
      docEnd.lastIndex = next;
      if (docEnd.exec(source)) {
        blank(docEnd.lastIndex, source.length);
        break;
      }
    }
    if (token === '\\endinput') {
      blank(start, source.length);
      break;
    }
  }
  if (!active) blank(inactiveStart, source.length);
  parts.push(source.slice(cursor));
  return parts.join('');
}

type IncludeType = NonNullable<ProjectFile['includeType']>;
const includeTypes = new Map<string, IncludeType>([
  ['\\input', 'input'], ['\\include', 'include'], ['\\subfile', 'subfile'],
  ['\\includestandalone', 'standalone'], ['\\import', 'import'], ['\\subimport', 'subimport'],
]);

interface IncludeMatch {
  start: number;
  end: number;
  type: IncludeType;
  name: string;
  directory: string;
}

/** Use only literal filenames. A replacement text is not an invocation. */
function* extractIncludes(
  active: string, dynamic: (offset: number, command: string) => void,
): Generator<IncludeMatch> {
  const tokens = /\\(?:[A-Za-z@]+|[\s\S])|[{}]/g;
  const argument = /\s*\{([^{}]*)\}/y;
  let depth = 0;
  let definitionDepth: number | undefined;
  let definitionArgs = 0;
  let includeOnly: Set<string> | 'dynamic' | undefined;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(active))) {
    const token = match[0];
    if (token === '{') {
      depth++;
      continue;
    }
    if (token === '}') {
      depth--;
      if (depth === definitionDepth && --definitionArgs <= 0) definitionDepth = undefined;
      continue;
    }
    if (definitionDepth === undefined && /^\\(?:[egx]?def|(?:new|renew|provide)command|DeclareRobustCommand|(?:new|renew)environment)$/.test(token)) {
      definitionDepth = depth;
      const nameBraced = /^\*?\s*\{/.test(active.slice(tokens.lastIndex, tokens.lastIndex + 64));
      definitionArgs = (nameBraced ? 1 : 0) + (token.endsWith('environment') ? 2 : 1);
      continue;
    }
    if (definitionDepth === undefined && /^\\(?:ifthenelse|IfFileExists|ifstrequal|ifblank|ifstrempty|ifboolexpr)$/.test(token)) {
      definitionDepth = depth;
      definitionArgs = token === '\\ifstrequal' ? 4 : 3;
      continue;
    }
    if (definitionDepth === undefined && token === '\\includeonly') {
      argument.lastIndex = tokens.lastIndex;
      const list = argument.exec(active)?.[1];
      includeOnly = list === undefined || /[\\#$~^]/.test(list)
        ? 'dynamic'
        : new Set(list.split(',').map(name => name.trim().replace(/\.tex$/, '')));
      continue;
    }
    const type = includeTypes.get(token);
    if (!type) continue;
    let pos = tokens.lastIndex;
    if (type === 'standalone') {
      const options = /\s*\[[^\]]*\]/y;
      options.lastIndex = pos;
      if (options.exec(active)) pos = options.lastIndex;
    }
    argument.lastIndex = pos;
    const dir = type === 'import' || type === 'subimport' ? argument.exec(active)?.[1] : '';
    const name = dir !== undefined ? argument.exec(active)?.[1].trim() : undefined;
    if (definitionDepth !== undefined || !name || dir === undefined || /[\\#$~^]/.test(dir + name)) {
      dynamic(match.index, token);
      continue;
    }
    tokens.lastIndex = argument.lastIndex;
    if (type === 'include' && includeOnly) {
      if (includeOnly === 'dynamic') { dynamic(match.index, token); continue; }
      if (!includeOnly.has(name.replace(/\.tex$/, ''))) continue;
    }
    yield { start: match.index, end: tokens.lastIndex, type, name, directory: dir.trim() };
  }
}

export interface MergeProjectContentWithSourceMapResult {
  merged: string;
  activeContent: string;
  sourceMap: SourceMap;
  sourceFiles: ReadonlyMap<string, string>;
  unresolvedIncludes: IncludeIssue[];
  files: ProjectFile[];
}

export function analyzeProjectStructure(
  mainFilePath: string,
  options: ResolveOptions = {}
): ProjectStructure {
  const mainFile = path.resolve(mainFilePath);
  const project = mergeProjectContentWithSourceMap(mainFile, options);
  return {
    mainFile,
    files: project.files,
    packages: detectPackages(project.sourceFiles.get(mainFile)!),
    baseDir: path.dirname(mainFile),
  };
}

export function mergeProjectContent(mainFilePath: string, options: ResolveOptions = {}): string {
  return mergeProjectContentWithSourceMap(mainFilePath, options).merged;
}

/**
 * The active path detects cycles. The source cache is separate: reusing bytes
 * must not suppress later occurrences, even under a different parent.
 */
export function mergeProjectContentWithSourceMap(
  mainFilePath: string,
  options: ResolveOptions = {}
): MergeProjectContentWithSourceMapResult {
  const main = path.resolve(mainFilePath);
  const baseDir = path.dirname(main);
  const {
    maxDepth = 10, maxExpansions = 4096, maxExpandedChars = 8 * 1024 * 1024,
    resolveSubfiles = true, resolveStandalone = true, resolveImport = true,
  } = options;
  const cache = new Map<string, string>();
  const sourceFiles = options.sourceFiles ?? cache;
  const files: ProjectFile[] = [];
  const seen = new Set<string>();
  const stack = new Set<string>();
  const sourceMap: SourceMap = [];
  const unresolvedIncludes: IncludeIssue[] = [];
  const raw: string[] = [];
  const active: string[] = [];
  let cursor = 0;
  let expansions = 0;
  let remaining = maxExpandedChars;

  function read(file: string): string | undefined {
    if (options.sourceFiles || cache.has(file)) return sourceFiles.get(file);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || !isPathInside(fs.realpathSync(baseDir), fs.realpathSync(file))) return undefined;
      const value = readFileWithEncoding(file);
      cache.set(file, value);
      return value;
    } catch {
      return undefined;
    }
  }

  function visit(
    file: string, source: string, inputDir: string, type?: IncludeType, parent?: string,
  ): void {
    stack.add(file);
    remaining -= source.length;
    if (!seen.has(file)) {
      seen.add(file);
      files.push({ path: file, role: type ? inferFileRole(file, source) : 'main', includeType: type, parent });
    }
    const issue = (offset: number, command: string, reason: IncludeIssue['reason'] = 'dynamic') => {
      unresolvedIncludes.push({ file, offset, command, reason });
    };
    let masked = maskInactiveTex(source, false, issue);
    let base = 0;
    if (type === 'subfile' || type === 'standalone') {
      const doc = /\\begin\s*\{document\}([\s\S]*?)\\end\s*\{document\}/.exec(masked);
      if (doc) {
        base = doc.index + doc[0].indexOf('{document}') + '{document}'.length;
        masked = doc[1];
      }
    }
    const append = (from: number, to: number) => {
      if (to <= from) return;
      raw.push(source.slice(base + from, base + to));
      active.push(masked.slice(from, to));
      sourceMap.push({ globalStart: cursor, globalEnd: cursor + to - from, file, localStart: base + from });
      cursor += to - from;
    };
    let start = 0;
    for (const inc of extractIncludes(masked, (at, cmd) => issue(base + at, cmd))) {
      const report = (reason: IncludeIssue['reason']) => issue(base + inc.start, masked.slice(inc.start, inc.end), reason);
      if (expansions >= maxExpansions) { report('expansion_limit'); break; }
      if (stack.size > maxDepth) { report('depth_limit'); break; }
      if ((inc.type === 'subfile' && !resolveSubfiles) ||
          (inc.type === 'standalone' && !resolveStandalone) ||
          ((inc.type === 'import' || inc.type === 'subimport') && !resolveImport)) {
        report('disabled');
        continue;
      }
      // Plain input/include do not change the job's search directory.
      // An import establishes a new base for nested inputs and subimports.
      const dir = path.resolve(inc.type === 'import' ? baseDir : inputDir, inc.directory);
      const candidate = path.resolve(dir, inc.name);
      if (path.isAbsolute(inc.name) || path.isAbsolute(inc.directory) || !isPathInside(baseDir, candidate)) {
        report('missing');
        continue;
      }
      let child = candidate;
      let value = read(child);
      if (value === undefined && !child.endsWith('.tex')) {
        child += '.tex';
        value = read(child);
      }
      if (value === undefined) { report('missing'); continue; }
      if (stack.has(child)) { report('cycle'); continue; }
      if (value.length > remaining) { report('size_limit'); break; }
      expansions++;
      append(start, inc.start);
      const childDir = inc.type === 'subfile' || inc.type === 'standalone' ? path.dirname(child) : dir;
      visit(child, value, childDir, inc.type, file);
      start = inc.end;
    }
    append(start, masked.length);
    stack.delete(file);
  }

  const first = read(main);
  if (first === undefined) throw new Error('Main file unavailable: ' + main);
  if (first.length > remaining) throw new Error('Main file exceeds the TeX expansion size limit');
  visit(main, first, baseDir);
  return {
    merged: raw.join(''), activeContent: active.join(''), sourceMap, sourceFiles,
    unresolvedIncludes, files,
  };
}
