import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { invalidParams, sortKeysRecursive } from '@nullius/shared';
import { StateManager } from '../state-manager.js';
import { assertNoSymlinkComponents, assertCommandAllowed, resolveUnderRoot, resolveWithinRoot, sanitizeRelativePath } from './path-safety.js';
import { checkReviewedFiles } from './reviewed-method.js';
import { fileArgumentCandidates, fileOperand } from './production-evidence.js';
import type { PreparedManifest } from './types.js';

function fileIdentity(file: string) {
  if (!fs.statSync(file).isFile()) throw invalidParams('execution inputs must be regular files', { file });
  const bytes = fs.readFileSync(file);
  return { path: fs.realpathSync.native(file), sha256: createHash('sha256').update(bytes).digest('hex'), size_bytes: bytes.length };
}

/** Resolve direct file operands relative to the child's cwd. Inline programs
 * and dynamically loaded dependencies remain the author's responsibility. */
function preflightInputs(prepared: PreparedManifest, argv: string[]) {
  const files = new Set<string>();
  const workspace = prepared.workspaceDir;
  const external = prepared.manifest.dependencies.external_dependency_refs ?? [];
  const program = path.basename(argv[0]!);
  const python = /^python(?:3(?:\.\d+)?)?$/u.test(program);
  const shell = program === 'bash' || program === 'sh';
  const inline = python || shell ? ['-c'] : program === 'node' ? ['-e', '--eval', '-p', '--print'] : ['-e', '--eval'];
  let needsScript = python || shell || program === 'node' || program === 'julia';
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (needsScript && inline.includes(arg)) {
      if (++i >= argv.length) throw invalidParams('missing inline preflight expression');
      needsScript = false;
      continue;
    }
    if (needsScript && python && arg === '-m') {
      const module = argv[++i];
      if (!module) throw invalidParams('missing preflight module');
      const stem = module.split('.').join('/');
      for (const suffix of ['.py', '/__init__.py', '/__main__.py']) {
        const candidate = path.join(workspace, stem + suffix);
        if (fs.existsSync(candidate)) files.add(candidate);
      }
      needsScript = false;
      continue;
    }
    if (needsScript && python && ['-W', '-X', '--check-hash-based-pycs'].includes(arg)) {
      if (++i >= argv.length) throw invalidParams('missing preflight interpreter option value');
      continue;
    }
    if (needsScript && /^--eval=/u.test(arg)) { needsScript = false; continue; }
    const operand = fileOperand(arg);
    if (arg.startsWith('-') && operand === arg && !fs.existsSync(path.resolve(workspace, operand))) continue;
    const local = resolveUnderRoot(workspace, operand);
    if (local) assertNoSymlinkComponents(workspace, local, 'preflight file argument');
    const candidate = local ?? path.resolve(workspace, operand);
    if (fs.existsSync(candidate)) {
      if (!local && !external.some(ref => ref.path === candidate)) {
        throw invalidParams('preflight file outside the workspace requires external_dependency_refs', { arg });
      }
      files.add(candidate);
    } else if (needsScript || /[/\\]|\.[a-zA-Z][a-zA-Z0-9_]*$/u.test(operand) || arg.startsWith('@')) {
      throw invalidParams('unresolved preflight file argument; stage the file and declare dependencies.data_files or external_dependency_refs', { arg });
    }
    if (!arg.startsWith('-')) needsScript = false;
  }
  return [...files].sort().map(file => {
    const local = resolveUnderRoot(workspace, file);
    if (local) assertNoSymlinkComponents(workspace, local, 'preflight input');
    const identity = fileIdentity(file);
    if (!local && !external.some(ref => ref.path === file && ref.sha256 === identity.sha256
      && (ref.size_bytes === undefined || ref.size_bytes === identity.size_bytes))) {
      throw invalidParams('preflight external input differs from its declared content', { file });
    }
    return identity;
  });
}

export function resolvePreflightRuntime(program: string, searchPath: string) {
  const candidates = path.isAbsolute(program) ? [program] : searchPath.split(path.delimiter).map(dir => path.join(dir, program));
  const executable = candidates.find(file => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  });
  if (!executable) throw new Error('manifest preflight executable is unavailable');
  return fileIdentity(executable);
}

export function preparedPreflight(prepared: PreparedManifest) {
  const template = prepared.manifest.preflight;
  if (!template?.length) return null;
  const step = prepared.steps.find(s => s.scriptPath === prepared.entryPointScriptPath) ?? prepared.steps[0]!;
  const argv = template.map(part => part.split('{entry}').join(prepared.entryPointScriptPath));
  if (argv.some(arg => arg.includes('\0'))) throw invalidParams('preflight arguments cannot contain NUL');
  assertCommandAllowed(argv);
  const runtime = resolvePreflightRuntime(argv[0]!, step.executionEnvironment.variables.PATH!);
  const inputs = preflightInputs(prepared, argv);
  argv[0] = runtime.path;
  return { argv, environment: step.executionEnvironment, stepLimitMinutes: step.timeoutMinutes, runtime_sha256: runtime.sha256, inputs };
}

/** Bind the inputs already declared by this execution; no complete runtime closure is claimed. */
export function executionBinding(projectRoot: string, prepared: PreparedManifest) {
  checkReviewedFiles(projectRoot, prepared.runDir, prepared.workspaceDir, prepared.manifest);
  const dependencies = prepared.manifest.dependencies;
  const names = new Set([...(dependencies.lock_files ?? []), ...(dependencies.data_files ?? [])].map(name => {
    if (path.isAbsolute(name) || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(name)) {
      throw invalidParams('declared workspace inputs must be relative', { name });
    }
    return sanitizeRelativePath(name, 'declared workspace input');
  }));
  for (const step of prepared.steps) for (const arg of fileArgumentCandidates(step.argv.slice(2))) {
    // An absolute argument may name a workspace file through an alias above
    // the workspace; the step-argument gate admits it as workspace-contained,
    // so it must be bound here too.
    const file = resolveUnderRoot(prepared.workspaceDir, arg);
    if (file !== null && fs.existsSync(file) && fs.statSync(file).isFile() && !prepared.steps.some(s => s.expectedOutputPaths.includes(file))) {
      names.add(path.relative(prepared.workspaceDir, file));
    }
  }
  const inputs = [...names].sort().map(name => {
    const file = resolveWithinRoot(prepared.workspaceDir, name, 'approved input');
    assertNoSymlinkComponents(prepared.workspaceDir, file, 'approved input');
    return fileIdentity(file);
  });
  const manifest = fileIdentity(prepared.manifestPath);
  if (manifest.sha256 !== prepared.manifestSha256) throw invalidParams('computation manifest changed after preparation');
  const execution = {
    project_root: fs.realpathSync.native(projectRoot), run_id: prepared.runId, run_dir: fs.realpathSync.native(prepared.runDir),
    manifest,
    steps: prepared.steps.map(step => ({ id: step.id, argv: step.argv, script: fileIdentity(step.scriptPath), runtime: fileIdentity(step.runtimeIdentity.canonical_path), environment: step.executionEnvironment, gates: step.gates })),
    step_order: prepared.stepOrder, preflight: preparedPreflight(prepared), inputs,
    external_dependencies: (dependencies.external_dependency_refs ?? []).map(ref => {
      const identity = fileIdentity(ref.path);
      if (ref.sha256 !== identity.sha256 || (ref.size_bytes !== undefined && ref.size_bytes !== identity.size_bytes)) {
        throw invalidParams('external dependency differs from its declared content', { file: ref.path });
      }
      return identity;
    }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  };
  const content = { ...execution, approval_policy: new StateManager(projectRoot).readPolicy() };
  return { content, sha256: digest(content) };
}

/** A policy edit alone cannot count as a correction to rejected source. */
export function executionSourceDigest(binding: ReturnType<typeof executionBinding>): string {
  // The manifest already binds every argument. Derived absolute paths may
  // spell the same project through different aliases on CLI and MCP.
  const { manifest, steps, preflight, inputs, external_dependencies } = binding.content;
  return digest({
    manifest, steps: steps.map(({ script, runtime }) => ({ script, runtime })),
    preflight: preflight && { runtime: preflight.runtime_sha256, inputs: preflight.inputs },
    inputs, external_dependencies,
  });
}

function digest(content: object): string {
  return createHash('sha256').update(JSON.stringify(sortKeysRecursive(content))).digest('hex');
}
