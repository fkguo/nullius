import type { ComputationManifestV1 } from '@nullius/shared';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { toPosixRelative } from './io.js';
import { assertNoSymlinkComponents, escapesBase, resolveWithinRoot } from './path-safety.js';
import type { ExecutionStatusFile, StepExecutionSnapshotV1, WorkspaceFileSnapshotEntry } from './types.js';

// Keep distinct evidence files portable across case-insensitive and
// Unicode-normalizing filesystems without rewriting the recorded name.
export function portableFileKey(name: string): string {
  return path.normalize(name).normalize('NFD').toUpperCase().toLowerCase();
}

export function fileOperand(arg: string): string {
  return arg.replace(/^--?[^=]+=/u, '').replace(/^@/u, '');
}

/** Include literal filenames as well as --option=file and @file operands.
 * Only real files or snapshot entries establish inputs. Never alter child argv. */
export function fileArgumentCandidates(args: readonly string[] = []): string[] {
  return args.flatMap(arg => {
    const operand = fileOperand(arg);
    return operand && operand !== arg ? [arg, operand] : [arg];
  });
}

/** A single step owns every declared file. With multiple steps, only
 * explicit step declarations establish who produced a top-level output.
 * Never change the manifest whose bytes the receipt authenticates. */
export function stepOutputNames(
  manifest: { steps?: unknown[]; outputs?: string[] },
  step: { expected_outputs?: string[] },
): string[] {
  const names = (step.expected_outputs ?? []).map(name => name.trim());
  if (manifest.steps?.length !== 1 || !Array.isArray(manifest.outputs)) return names;
  const declared = new Set(names.map(name => path.normalize(name)));
  for (const output of manifest.outputs) {
    const name = output.trim();
    const key = path.normalize(name);
    if (!declared.has(key)) names.push(name);
    declared.add(key);
  }
  return names;
}

function regularFileBytes(workspaceDir: string, relativePath: string): Buffer {
  if (path.isAbsolute(relativePath)) throw new Error('expected a workspace-relative evidence path');
  const file = resolveWithinRoot(workspaceDir, relativePath, 'production evidence');
  assertNoSymlinkComponents(workspaceDir, file, 'production evidence');
  if (!fs.lstatSync(file).isFile()) throw new Error('production evidence must be a regular file');
  return fs.readFileSync(file);
}

/** Recover only the spelling of the original directory. The immutable argv
 * must include the exact run root, run id and relative artifact path. Never
 * probe it for files, even when an old copy is still accessible. */
export function recordedRunDirectory(runDir: string, recorded: string, relative: string): string {
  const run = path.relative(path.resolve(runDir, '../../..'), runDir);
  const name = path.normalize(relative);
  if (!path.isAbsolute(recorded) || path.resolve(recorded) !== recorded || escapesBase(name)
      || !recorded.endsWith(path.sep + path.join(run, name))) {
    throw new Error('recorded structured argv does not match the run and artifact path');
  }
  return recorded.slice(0, -name.length - 1);
}

export function recordedWorkspace(runDir: string, status: ExecutionStatusFile): string {
  const local = path.dirname(status.manifest_path);
  const first = status.steps.find(step => !path.isAbsolute(step.script));
  // Absolute script names are user data. They cannot establish a relocation.
  if (!first) return path.join(runDir, local);
  const script = (step: typeof first) => step.command[step.tool === 'mathematica' ? 2 : 1]!;
  const run = recordedRunDirectory(runDir, script(first), path.join(local, first.script));
  const workspace = path.join(run, local);
  for (const step of status.steps) {
    if (script(step) !== path.resolve(workspace, step.script)) {
      throw new Error('inconsistent workspace in recorded structured argv');
    }
  }
  return workspace;
}

/** Only absolute operands resolved inside the original workspace may be
 * projected onto the retained one. Explicit external dependencies stay put. */
export function workspaceOperand(status: ExecutionStatusFile, original: string, arg: string): string {
  if (!path.isAbsolute(arg)) return arg;
  const relative = toPosixRelative(original, arg);
  if (!escapesBase(relative)) return relative;
  const alias = status.workspace_inputs?.aliases[arg];
  if (alias === undefined) return arg;
  if (escapesBase(path.normalize(alias))) throw new Error('invalid workspace argument binding');
  return alias;
}

/** Resolve the producing step and its declared prerequisites in the retained
 * workspace. Extra files (including scratch notes) have no bearing on this check.
 * The manifest and status must already have been checked against the receipt. */
export function checkRetainedInputs(
  runDir: string, manifest: ComputationManifestV1, step: ExecutionStatusFile['steps'][number], status: ExecutionStatusFile,
): void {
  const workspace = path.dirname(resolveWithinRoot(runDir, status.manifest_path, 'manifest'));
  const original = recordedWorkspace(runDir, status);
  if (step.pre_snapshot_path !== `logs/${step.id}/pre_snapshot_v1.json`) throw new Error('unexpected pre-spawn snapshot path');
  const data = regularFileBytes(workspace, step.pre_snapshot_path);
  if (createHash('sha256').update(data).digest('hex') !== step.pre_snapshot_sha256) throw new Error('pre-spawn snapshot changed');
  const pre = JSON.parse(data.toString('utf8')) as StepExecutionSnapshotV1;
  if (pre.schema_version !== 1 || pre.phase !== 'pre_spawn' || pre.step_id !== step.id
    || pre.manifest_ref.sha256 !== status.manifest_sha256 || pre.script_ref.sha256 !== step.script_pre_sha256
    || !Array.isArray(pre.workspace_file_refs)) throw new Error('pre-spawn snapshot does not match this step');

  const files = new Map(pre.workspace_file_refs.map(ref => [ref.relative_path, ref]));
  const names = new Set([...(manifest.dependencies.data_files ?? []), ...(manifest.dependencies.lock_files ?? [])]);
  function addOperand(arg: string) {
    const local = workspaceOperand(status, original, arg);
    if (path.isAbsolute(local)) {
      if (!status.workspace_inputs && !manifest.dependencies.external_dependency_refs?.some(ref => ref.path === arg)) {
        throw new Error('cannot establish the original workspace binding of an absolute argument');
      }
      return;
    }
    const relative = toPosixRelative(workspace, path.resolve(workspace, local));
    if (!escapesBase(relative) && files.has(relative)) names.add(relative);
  }
  if (status.workspace_inputs) {
    for (const name of status.workspace_inputs.preflight) names.add(name);
  } else {
    // Older records have only the manifest and the pre-spawn inventory.
    for (const [index, part] of (manifest.preflight ?? []).entries()) {
      const operand = fileOperand(part).replaceAll('{entry}', manifest.entry_point.script);
      if (index === 0 && (!path.isAbsolute(operand) || escapesBase(path.relative(original, operand)))) continue;
      if (manifest.preflight?.[index - 1] === '-m') {
        for (const suffix of ['.py', '/__init__.py', '/__main__.py']) addOperand(operand.replaceAll('.', '/') + suffix);
      } else {
        addOperand(operand);
      }
    }
  }
  const required = new Set([step.id]);
  const byId = new Map(manifest.steps.map(item => [item.id, item]));
  for (const id of required) {
    const item = byId.get(id);
    if (!item?.script) throw new Error(`missing producing script for ${id}`);
    names.add(workspaceOperand(status, original, item.script.trim()));
    for (const parent of item.depends_on ?? []) required.add(parent);
    for (const arg of fileArgumentCandidates(item.args)) addOperand(arg);
  }
  for (const name of names) {
    if (path.isAbsolute(name)) throw new Error('expected a workspace-relative retained input');
    const relative = toPosixRelative(workspace, resolveWithinRoot(workspace, name, 'retained input'));
    const ref = files.get(relative);
    if (!ref || (relative === pre.script_ref.relative_path && ref.sha256 !== step.script_pre_sha256)) {
      throw new Error(`no matching pre-spawn input for ${name}`);
    }
    const bytes = regularFileBytes(workspace, relative);
    if (bytes.length !== ref.size_bytes || createHash('sha256').update(bytes).digest('hex') !== ref.sha256) {
      throw new Error(`retained input changed: ${name}`);
    }
  }
}

/** Evidence of production for one step, independent of the whole-run outcome.
 * The caller binds the execution status to the run, attempt and manifest.
 * A missing snapshot disqualifies the step. An output that later changed
 * disqualifies only that file, leaving its verified siblings available. */
export function verifiedStepOutputs(
  workspaceDir: string,
  step: ExecutionStatusFile['steps'][number],
  manifestSha256: string,
): WorkspaceFileSnapshotEntry[] {
  if (step.status !== 'completed' || step.exit_code !== 0 || !step.completed_at
    || !Array.isArray(step.output_refs) || !step.output_refs.length
    || !Array.isArray(step.expected_outputs)
    || step.post_snapshot_path !== `logs/${step.id}/post_snapshot_v1.json`
    || !step.post_snapshot_sha256) return [];

  const declared = new Set<string>();
  const outputs = new Map<string, WorkspaceFileSnapshotEntry>();
  try {
    const bytes = regularFileBytes(workspaceDir, step.post_snapshot_path);
    if (createHash('sha256').update(bytes).digest('hex') !== step.post_snapshot_sha256) return [];
    const snapshot = JSON.parse(bytes.toString('utf8')) as StepExecutionSnapshotV1;
    if (snapshot.schema_version !== 1 || snapshot.phase !== 'post_exit' || snapshot.step_id !== step.id
      || snapshot.manifest_ref.sha256 !== manifestSha256 || !Array.isArray(snapshot.output_refs)
      || !step.script_post_sha256 || step.script_post_sha256 !== step.script_pre_sha256
      || snapshot.script_ref.sha256 !== step.script_post_sha256
      || snapshot.script_ref.relative_path !== toPosixRelative(workspaceDir, path.resolve(workspaceDir, step.script))) return [];
    for (const name of step.expected_outputs) declared.add(toPosixRelative(workspaceDir, path.resolve(workspaceDir, name)));
    for (const ref of snapshot.output_refs) {
      if (outputs.has(ref.relative_path)) return [];
      outputs.set(ref.relative_path, ref);
    }
  } catch {
    return [];
  }

  return step.output_refs.filter(ref => {
    try {
      const relative = ref.relative_path;
      const match = outputs.get(relative);
      if (!declared.has(relative) || !match || match.sha256 !== ref.sha256 || match.size_bytes !== ref.size_bytes) return false;
      const bytes = regularFileBytes(workspaceDir, relative);
      return bytes.length === ref.size_bytes && createHash('sha256').update(bytes).digest('hex') === ref.sha256;
    } catch {
      return false;
    }
  });
}
