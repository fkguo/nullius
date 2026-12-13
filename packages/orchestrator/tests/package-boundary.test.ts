import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// `nullius workflow-plan` is a native TS front door in the orchestrator
// package, so it may consume the checked-in literature workflow pack in
// addition to shared contract/control-plane helpers.
const ALLOWED_WORKSPACE_IMPORTS = new Set([
  '@nullius/shared',
  '@nullius/literature-workflows',
]);
// Exact-name only: `app-state` or `ui-kit` do not match these reserved
// top-level shell/app-layer directory names.
const FORBIDDEN_TOP_LEVEL_DIRS = new Set(['shell', 'frontend', 'gateway', 'ui', 'web', 'app']);

function repoRootFromThisFile(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', '..');
}

function collectTsFiles(dirPath: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(fullPath));
      continue;
    }
    if (entry.isFile() && fullPath.endsWith('.ts')) {
      out.push(fullPath);
    }
  }
  return out.sort((left, right) => left.localeCompare(right));
}

// The boundary is package-level: a specifier is allowed when its workspace
// PACKAGE (`@scope/name`) is allowed, including a package's sanctioned subpath
// exports (e.g. `@nullius/shared/graph-viz`). The package's own `exports`
// map still gates which subpaths actually resolve.
function workspacePackageName(specifier: string): string {
  return specifier.split('/').slice(0, 2).join('/');
}

function findWorkspaceImportOffenders(source: string, relativePath: string): string[] {
  const offenders: string[] = [];
  const importPattern = /['"](@nullius\/[^'"]+)['"]/g;
  for (const [index, line] of source.split('\n').entries()) {
    if (!line.includes('@nullius/')) continue;
    if (!/(?:^\s*import\b|^\s*export\b|\bfrom\s*['"]|\bimport\s*\()/.test(line)) continue;
    importPattern.lastIndex = 0;
    for (const match of line.matchAll(importPattern)) {
      if (match[1] === '@nullius/idea-engine/handoff' && [
        'computation/idea-source.ts', 'computation/staged-idea-artifacts.ts', 'computation/idea-engine-feedback.ts',
      ].includes(relativePath)) continue;
      if (!ALLOWED_WORKSPACE_IMPORTS.has(workspacePackageName(match[1]!))) {
        offenders.push(`L${index + 1}:${match[1]}`);
      }
    }
  }
  return offenders;
}

function isForbiddenUiSpecifier(specifier: string): boolean {
  return (
    specifier === 'react' ||
    specifier === 'react-dom' ||
    specifier === 'next' ||
    specifier === 'vite' ||
    specifier === 'electron' ||
    specifier === 'expo' ||
    specifier === 'react-native' ||
    specifier.startsWith('@tauri-apps/')
  );
}

function findUiImportOffenders(source: string): string[] {
  const offenders: string[] = [];
  const importPattern = /['"]([^'"]+)['"]/g;
  for (const [index, line] of source.split('\n').entries()) {
    if (!/(?:^\s*import\b|^\s*export\b|\bfrom\s*['"]|\bimport\s*\()/.test(line)) continue;
    importPattern.lastIndex = 0;
    for (const match of line.matchAll(importPattern)) {
      const specifier = match[1]!;
      if (isForbiddenUiSpecifier(specifier)) {
        offenders.push(`L${index + 1}:${specifier}`);
      }
    }
  }
  return offenders;
}

function packageDependencyOffenders(packageJsonPath: string): string[] {
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')) as Record<string, unknown>;
  const dependencyGroups = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
  const offenders: string[] = [];
  for (const group of dependencyGroups) {
    const entries = packageJson[group];
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    for (const name of Object.keys(entries)) {
      if (name === '@nullius/idea-engine' && group === 'dependencies') continue;
      if (name.startsWith('@nullius/') && !ALLOWED_WORKSPACE_IMPORTS.has(name)) {
        offenders.push(`${group}:${name}`);
      }
      if (isForbiddenUiSpecifier(name)) {
        offenders.push(`${group}:${name}`);
      }
    }
  }
  return offenders.sort((left, right) => left.localeCompare(right));
}

function findStaticCliCommandImportOffenders(source: string): string[] {
  const allowedTopLevelCliImports = new Set(['./cli-args.js', './cli-help.js', './cli-project-root.js']);
  const importPattern = /^\s*import\s+(?!type\b)[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm;
  const offenders: string[] = [];
  for (const match of source.matchAll(importPattern)) {
    const specifier = match[1]!;
    if (specifier.startsWith('./cli-') && !allowedTopLevelCliImports.has(specifier)) {
      const line = source.slice(0, match.index).split('\n').length;
      offenders.push(`L${line}:${specifier}`);
    }
  }
  return offenders;
}

function findScatteredRunReadModelLedgerReads(source: string): string[] {
  const readPattern = /fs\.readFileSync\(([^)]*(?:ledgerPath|ledger\.jsonl)[^)]*)\)/g;
  return [...source.matchAll(readPattern)].map(match => {
    const line = source.slice(0, match.index).split('\n').length;
    return `L${line}:${match[1]!.replace(/\s+/g, ' ').trim()}`;
  });
}

describe('orchestrator package boundary', () => {
  it('limits workspace imports to shared, the literature workflow pack and the read-only promotion boundary', () => {
    const repoRoot = repoRootFromThisFile();
    const srcRoot = path.join(repoRoot, 'packages', 'orchestrator', 'src');
    const offenders = collectTsFiles(srcRoot).flatMap(filePath => {
      const relPath = path.relative(repoRoot, filePath);
      const source = fs.readFileSync(filePath, 'utf-8');
      return findWorkspaceImportOffenders(source, path.relative(srcRoot, filePath).split(path.sep).join('/')).map(match => `${relPath}:${match}`);
    });

    expect(offenders).toEqual([]);
  });

  it('keeps campaign mutation APIs out of all orchestrator modules', () => {
    const adapter = 'computation/idea-source.ts';
    const read = "import { committedHandoffRef } from '@nullius/idea-engine/handoff';";
    expect(findWorkspaceImportOffenders(read, adapter)).toEqual([]);
    const feedback = 'computation/idea-engine-feedback.ts';
    expect(findWorkspaceImportOffenders("import { payloadHash } from '@nullius/idea-engine/handoff';", feedback)).toEqual([]);
    expect(findWorkspaceImportOffenders(read, 'cli.ts')).toHaveLength(1);
    for (const name of ['@nullius/idea-engine', '@nullius/idea-engine/dist/index.js', '@nullius/idea-mcp']) {
      for (const file of [adapter, feedback, 'computation/staged-idea-artifacts.ts']) {
        expect(findWorkspaceImportOffenders(`import { IdeaEngineRpcService } from '${name}';`, file)).toHaveLength(1);
      }
    }
  });

  it('keeps orchestrator free of UI and app-shell imports/dependencies', () => {
    const repoRoot = repoRootFromThisFile();
    const srcRoot = path.join(repoRoot, 'packages', 'orchestrator', 'src');
    const sourceOffenders = collectTsFiles(srcRoot).flatMap(filePath => {
      const relPath = path.relative(repoRoot, filePath);
      const source = fs.readFileSync(filePath, 'utf-8');
      return findUiImportOffenders(source).map(match => `${relPath}:${match}`);
    });
    const packageJsonPath = path.join(repoRoot, 'packages', 'orchestrator', 'package.json');
    const dependencyOffenders = packageDependencyOffenders(packageJsonPath);

    expect([...sourceOffenders, ...dependencyOffenders]).toEqual([]);
  });

  it('keeps nullius CLI command handlers out of the top-level startup path', () => {
    const repoRoot = repoRootFromThisFile();
    const cliSourcePath = path.join(repoRoot, 'packages', 'orchestrator', 'src', 'cli.ts');
    const source = fs.readFileSync(cliSourcePath, 'utf-8');

    expect(findStaticCliCommandImportOffenders(source)).toEqual([]);
  });

  it('keeps status read-model ledger parsing on one shared read path', () => {
    const repoRoot = repoRootFromThisFile();
    const readModelPath = path.join(repoRoot, 'packages', 'orchestrator', 'src', 'orch-tools', 'run-read-model.ts');
    const source = fs.readFileSync(readModelPath, 'utf-8');

    expect(findScatteredRunReadModelLedgerReads(source)).toHaveLength(1);
  });

  it('keeps top-level shell and app-layer directories out of orchestrator/src', () => {
    const repoRoot = repoRootFromThisFile();
    const srcRoot = path.join(repoRoot, 'packages', 'orchestrator', 'src');
    const offenders = fs.readdirSync(srcRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && FORBIDDEN_TOP_LEVEL_DIRS.has(entry.name))
      .map(entry => entry.name)
      .sort((left, right) => left.localeCompare(right));

    expect(offenders).toEqual([]);
  });
});
