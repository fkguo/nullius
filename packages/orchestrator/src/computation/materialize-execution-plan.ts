import * as fs from 'node:fs';
import * as path from 'node:path';
import { invalidParams, sortKeysRecursive, type ComputationManifestV1, type ExecutionPlanV1 } from '@nullius/shared';
import { utcNowIso } from '../util.js';
import { assertComputationStaging, assertStagedFile } from './staging.js';
import { methodManifest, parseProviderBackedMethodBundle, type ProviderMethodSpecFile, type ProviderBackedMethodBundle } from './reviewed-method.js';
import { assertNoSymlinkComponents } from './path-safety.js';
import { ensureDir, toPosixRelative, writeJsonAtomic, writeTextAtomic } from './io.js';
import { assertComputationManifestValid, topologicalOrder } from './manifest.js';

export interface MaterializedExecutionPlan {
  manifestPath: string;
  manifest: ComputationManifestV1;
}

function materializationError(message: string, details: Record<string, unknown> = {}): never {
  throw invalidParams(message, { validation_layer: 'materialization', ...details });
}

interface MaterializationOptions {
  reviewed?: { path: string; sha256: string; handoff_sha256: string };
  projectRoot?: string;
  requireSelectedRun?: boolean;
  methodSpec?: Record<string, unknown> | null;
}

/**
 * Write the method's files under `computationDir`. Every target is checked
 * before the first write, as the manifest's own paths are checked when it is
 * prepared: it stays within the run directory, and no existing component from
 * the run directory down is a symbolic link, so a link left in the run
 * directory cannot carry a file elsewhere.
 */
function writeProviderFiles(runDir: string, computationDir: string, files: ProviderMethodSpecFile[]): void {
  const targets = files.map((file, index) => {
    const filePath = path.join(computationDir, file.path);
    assertNoSymlinkComponents(runDir, filePath, `method_spec.files[${index}].path`, { allowMissingLeaf: true });
    assertStagedFile(runDir, filePath);
    if (path.relative(computationDir, filePath).toLowerCase() === 'manifest.json') {
      materializationError('method_spec.files cannot replace the generated manifest');
    }
    return { file, filePath };
  });
  for (const { file, filePath } of targets) {
    ensureDir(path.dirname(filePath));
    writeTextAtomic(filePath, file.content);
    if (file.executable) {
      fs.chmodSync(filePath, 0o755);
    }
  }
}

/** True only for a timestamp in exactly the form `utcNowIso` writes, naming a real instant. */
function isUtcSecondTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const instant = new Date(value);
  return !Number.isNaN(instant.getTime()) && instant.toISOString().replace(/\.\d{3}Z$/, 'Z') === value;
}

/**
 * `fresh` carrying the creation time of the artifact already staged at
 * `filePath` when their content is otherwise identical. An A3 approval binds
 * the exact staged bytes, so planning again from unchanged inputs must
 * reproduce them; a new timestamp alone would void the approval. Any change
 * in content, or a staged timestamp not in the form planning writes, still
 * yields a newly stamped artifact.
 */
export function keepStagedCreatedAt<T extends { created_at?: string }>(filePath: string, fresh: T): T {
  let staged: unknown;
  try {
    staged = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return fresh;
  }
  if (!staged || typeof staged !== 'object' || Array.isArray(staged)) return fresh;
  const { created_at: stagedAt, ...stagedContent } = staged as Record<string, unknown>;
  const { created_at: _freshAt, ...content } = fresh;
  return isUtcSecondTimestamp(stagedAt)
    && JSON.stringify(sortKeysRecursive(stagedContent)) === JSON.stringify(sortKeysRecursive(content))
    ? { ...fresh, created_at: stagedAt }
    : fresh;
}

function materializeProviderBackedManifest(
  runDir: string,
  executionPlan: ExecutionPlanV1,
  bundle: ProviderBackedMethodBundle,
  reviewed?: MaterializationOptions['reviewed'],
): MaterializedExecutionPlan {
  const computationDir = path.join(runDir, 'computation');
  const manifestPath = path.join(computationDir, 'manifest.json');
  // Checked before the first write, like the method's files: the manifest is
  // neither read nor written through a link in the run directory, also when
  // the method has no files.
  assertNoSymlinkComponents(runDir, manifestPath, 'computation/manifest.json', { allowMissingLeaf: true });
  const names = new Set(bundle.files.map(file => file.path));
  if (new Set(bundle.files.map(file => file.path.toLowerCase())).size !== bundle.files.length
    || bundle.files.some(file => file.path === '.' || bundle.files.some(other => other.path.toLowerCase().startsWith(file.path.toLowerCase() + '/')))) {
    materializationError('duplicate or overlapping method file paths');
  }
  for (const phase of bundle.phases) {
    if (!names.has(phase.script)) materializationError(`phase script is not supplied by the method: ${phase.script}`);
    for (const output of phase.outputs) {
      if (bundle.files.some(file => file.path.toLowerCase() === output.toLowerCase())) materializationError('method output would replace an input');
    }
  }
  const fresh = assertComputationManifestValid({
    ...methodManifest(executionPlan.objective, bundle, reviewed), created_at: utcNowIso(),
  });
  topologicalOrder(fresh.steps);
  writeProviderFiles(runDir, computationDir, bundle.files);
  const manifest = keepStagedCreatedAt(manifestPath, fresh);
  writeJsonAtomic(manifestPath, manifest);
  return { manifestPath, manifest };
}

export function materializeExecutionPlan(
  runDir: string,
  executionPlan: ExecutionPlanV1,
  options: MaterializationOptions = {},
): MaterializedExecutionPlan {
  assertComputationStaging(runDir, {
    projectRoot: options.projectRoot, runId: executionPlan.run_id, requireSelectedRun: options.requireSelectedRun,
  });
  if (executionPlan.tasks.length === 0) {
    materializationError('execution_plan_v1 must contain at least one task before materialization');
  }
  if (!options.methodSpec) {
    materializationError('method_spec with files and run_card is required to materialize executable computation');
  }
  return materializeProviderBackedManifest(runDir, executionPlan, parseProviderBackedMethodBundle(options.methodSpec), options.reviewed);
}

export function executionPlanArtifactPath(runDir: string): string {
  return path.join(runDir, 'computation', 'execution_plan_v1.json');
}

export function executionPlanRelativePath(runDir: string): string {
  return toPosixRelative(runDir, executionPlanArtifactPath(runDir));
}
