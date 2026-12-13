import { resolveLifecycleProjectRoot } from './cli-project-root.js';
import { describeFile, exportDestination, bulkIssues, publishArchive, readableRunId } from './export-archive.js';
import { sha256Text } from './computation/io.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type CliIo } from './cli-lifecycle.js';
import { nulliusControlDir, StateManager } from './state-manager.js';
import { resolveUserPath } from './project-policy.js';
import { readRunDirFor, resolveEvidencePath } from './run-directories.js';
import { escapesBase } from './computation/path-safety.js';

type ExportOptions = { includeKbProfile: boolean; out: string | null; runId: string | null; runRoot: string | null; check?: string; digest?: string };

function parseExportArgs(args: string[]): ExportOptions {
  const options: ExportOptions = { includeKbProfile: false, out: null, runId: null, runRoot: null };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const [flag, inlineValue] = arg.split(/=(.*)/su);
    if (arg === '--include-kb-profile') options.includeKbProfile = true;
    else if (flag === '--check-snapshot' || flag === '--snapshot-sha256' || flag === '--run-id' || flag === '--out' || flag === '--run-root') {
      const value = inlineValue ?? args[++index] ?? '';
      if (!value || (inlineValue === undefined && value.startsWith('-'))) throw new Error(`missing value for ${flag}`);
      if (flag === '--check-snapshot') options.check = value;
      else if (flag === '--snapshot-sha256') options.digest = value;
      else if (flag === '--run-id') options.runId = value;
      else if (flag === '--run-root') options.runRoot = value;
      else options.out = value;
    } else {
      throw new Error(`unknown export argument: ${arg}`);
    }
  }
  if ((options.check && (options.includeKbProfile || options.runId || options.out || options.runRoot))
      || (options.digest && !options.check)) {
    throw new Error('Use --check-snapshot <directory> [--snapshot-sha256 <digest>] separately from archive creation');
  }
  return options;
}

function relativePath(projectRoot: string, filePath: string): string {
  return path.relative(projectRoot, filePath).replaceAll(path.sep, '/');
}

function safeKbFile(projectRoot: string, candidatePath: string): string {
  const normalized = candidatePath.replaceAll('\\', '/').replace(/^\.\//u, '').trim();
  if (!normalized) throw new Error('empty path');
  if (path.isAbsolute(normalized) || normalized.startsWith('~') || path.parse(normalized).root) throw new Error(`absolute path is not allowed: ${normalized}`);
  if (normalized.split('/').includes('..')) throw new Error(`path traversal is not allowed: ${normalized}`);
  const resolved = path.resolve(projectRoot, normalized);
  const kbRoot = path.resolve(projectRoot, 'knowledge_base');
  if (escapesBase(path.relative(kbRoot, resolved))) throw new Error(`path is outside knowledge_base/: ${normalized}`);
  // Export only original bytes from within the knowledge base.
  resolveEvidencePath(projectRoot, resolved);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new Error(`missing file: ${normalized}`);
  return resolved;
}

export async function runExportCommand(project: string | null, cwd: string, args: string[], io: CliIo): Promise<void> {
  const options = parseExportArgs(args);
  if (options.check) {
    const { checkSnapshot } = await import('./export-snapshot.js');
    const checked = checkSnapshot(resolveUserPath(options.check, cwd), options.digest);
    io.stdout(JSON.stringify(checked, null, 2) + '\n');
    return;
  }
  const projectRoot = resolveLifecycleProjectRoot(project, cwd);
  const runId = options.runId ?? new StateManager(projectRoot).readState().run_id;
  if (!runId) throw new Error('missing run_id (pass --run-id or start a run first)');
  if (!readableRunId(runId)) throw new Error('run_id must be one safe path segment');

  const outPath = options.out ? resolveUserPath(options.out, cwd) : path.join(projectRoot, 'exports', `${runId}.zip`);

  const baseDir = readRunDirFor(projectRoot, runId, options.runRoot ?? undefined);
  exportDestination(projectRoot, outPath);
  const runRoot = relativePath(projectRoot, path.dirname(baseDir));
  const files = new Set<string>();
  const issues: string[] = [];
  const bulkProblems: string[] = [];
  const pending = fs.existsSync(baseDir) ? [baseDir] : [];
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.name === '.git' || entry.name === '.nullius' || file === nulliusControlDir(projectRoot)) {
        issues.push(`excluded control path: ${relativePath(projectRoot, file)}`);
      } else if (entry.isFile()) files.add(file);
      else if (entry.name === 'bulk_manifest.json') bulkProblems.push(`not a regular bulk manifest: ${relativePath(projectRoot, file)}`);
      else if (entry.isDirectory()) pending.push(file);
      else issues.push(`excluded non-regular file: ${relativePath(projectRoot, file)}`);
    }
  }

  if (options.includeKbProfile) {
    const profilePath = resolveEvidencePath(projectRoot, path.join(baseDir, 'kb_profile', 'kb_profile.json'));
    if (!fs.existsSync(profilePath)) throw new Error(`--include-kb-profile requires kb_profile.json: ${relativePath(projectRoot, profilePath)}`);
    const payload = JSON.parse(fs.readFileSync(profilePath, 'utf-8')) as Record<string, unknown>;
    const selected = Array.isArray(payload.selected) ? payload.selected : [];
    const candidates = [
      typeof payload.kb_index_path === 'string' ? payload.kb_index_path : null,
      typeof payload.source === 'string' ? payload.source : null,
      ...selected.map(item => typeof item === 'object' && item && typeof (item as { path?: unknown }).path === 'string' ? String((item as { path: string }).path) : null),
    ].filter((value): value is string => Boolean(value?.trim()));
    const issues: string[] = [];
    for (const candidate of new Set(candidates)) {
      try {
        files.add(safeKbFile(projectRoot, candidate));
      } catch (error) {
        issues.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (issues.length > 0) throw new Error(`kb-profile export safety check failed:\n${issues.slice(0, 10).map(item => `- ${item}`).join('\n')}`);
  }

  const entries = [...files].map(file => relativePath(projectRoot, file)).sort().map(name => describeFile(projectRoot, name));
  if (!entries.length) throw new Error(`EXPORT_PAYLOAD_UNAVAILABLE: no exportable files were found for run ${runId}`);
  bulkProblems.push(...bulkIssues(projectRoot, entries, { runRoot, runId }));
  if (bulkProblems.length && runRoot !== 'team/runs') {
    throw new Error(`EXPORT_BULK_UNAVAILABLE: ${bulkProblems.join('; ')}. Use run_storage.py verify ${runRoot}/${runId} and materialize recoverable files before exporting.`);
  }
  issues.push(...bulkProblems);
  const { captureSnapshot } = await import('./export-snapshot.js');
  const snapshot = captureSnapshot(projectRoot, runRoot, runId, entries, issues);
  await publishArchive(projectRoot, outPath, entries, snapshot);
  if (issues.length) io.stderr(`EXPORT_PARTIAL: ${issues.join('; ')}\n`);
  io.stdout(`[${issues.length ? 'partial' : 'ok'}] wrote: ${outPath}\n`);
  if (snapshot) io.stdout(`snapshot_sha256: ${sha256Text(snapshot)}\n`);
}
