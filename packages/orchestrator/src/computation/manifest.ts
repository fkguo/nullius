import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { APPROVAL_GATE_IDS, invalidParams, notFound, type ComputationManifestV1 } from '@nullius/shared';
import computationManifestSchema from '../../../../meta/schemas/computation_manifest_v1.schema.json' with { type: 'json' };
import { runDirFor } from '../run-paths.js';
import { checkReviewedFiles } from './reviewed-method.js';
import { portableFileKey, stepOutputNames } from './production-evidence.js';
import { toPosixRelative } from './io.js';
import {
  assertCommandAllowed,
  assertNoSymlinkComponents,
  buildToolCommand,
  resolveWithinRoot,
  runtimeTokenForTool,
  sanitizeRelativePath,
} from './path-safety.js';
import { resolveCanonicalNativeRuntime } from './runtime-identity.js';
import { assertPackageLocks, buildProductionEnvironment } from './dependency-closure.js';
import type { ExecuteComputationManifestInput, PreparedManifest, StepCommandPlan } from './types.js';

type AjvConstructor = new (options: Record<string, unknown>) => {
  compile: (schema: Record<string, unknown>) => {
    (value: unknown): boolean;
    errors?: unknown[];
  };
};

const Ajv2020Ctor = Ajv2020 as unknown as AjvConstructor;

const validator = new Ajv2020Ctor({ allErrors: true, strict: false, validateFormats: false }).compile(
  computationManifestSchema as Record<string, unknown>,
);

function manifestSchemaError(message: string, details: Record<string, unknown> = {}): never {
  throw invalidParams(message, { validation_layer: 'manifest_schema', ...details });
}

function readinessError(message: string, details: Record<string, unknown> = {}): never {
  throw invalidParams(message, { validation_layer: 'dry_run_readiness', ...details });
}

// New scripts and outputs must survive a move even when the original path
// was inside this workspace. Historical parsing and user argv are separate.
function relativeExecutionFile(name: string, label: string): string {
  const file = sanitizeRelativePath(name, label);
  if (path.win32.isAbsolute(file)) readinessError(`${label} must be a workspace-relative path`);
  return file;
}

export function assertComputationManifestValid(raw: unknown): ComputationManifestV1 {
  if (!validator(raw)) {
    manifestSchemaError('manifest failed computation_manifest_v1 validation', {
      issues: validator.errors ?? [],
    });
  }
  return raw as ComputationManifestV1;
}

export function topologicalOrder(steps: ComputationManifestV1['steps']): string[] {
  const nodes = new Map<string, Set<string>>();
  const reverse = new Map<string, Set<string>>();
  for (const step of steps) {
    nodes.set(step.id, new Set(step.depends_on ?? []));
    reverse.set(step.id, new Set());
  }
  for (const [id, deps] of nodes.entries()) {
    for (const dep of deps) {
      if (!nodes.has(dep)) {
        readinessError(`step '${id}' depends on unknown step '${dep}'`);
      }
      reverse.get(dep)!.add(id);
    }
  }
  const ready = [...nodes.entries()].filter(([, deps]) => deps.size === 0).map(([id]) => id).sort();
  const order: string[] = [];
  while (ready.length > 0) {
    const next = ready.shift()!;
    order.push(next);
    for (const child of [...(reverse.get(next) ?? [])].sort()) {
      const deps = nodes.get(child)!;
      deps.delete(next);
      if (deps.size === 0 && !order.includes(child) && !ready.includes(child)) {
        ready.push(child);
        ready.sort();
      }
    }
  }
  if (order.length !== steps.length) {
    readinessError('step dependency graph contains a cycle');
  }
  return order;
}

function assertDirectory(root: string, directory: string): void {
  assertNoSymlinkComponents(root, directory, 'computation directory');
  const existing = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) readinessError(`expected a directory at ${directory}`);
}

// Retry must be able to discover the status and preserve the inputs.
// A custom manifest need not be named manifest.json: its status names it.
function assertWorkspaceLocation(runDir: string, workspaceDir: string): void {
  const relative = toPosixRelative(runDir, workspaceDir);
  let parent = runDir;
  for (const [index, segment] of relative.split('/').entries()) {
    const name = segment.toLowerCase();
    if (name === '.git' || (index === 0 && ['attempts', 'artifacts', 'approvals'].includes(name))
      || (['logs', 'outputs', 'workspace'].includes(name)
        && ((index === 1 && path.basename(parent).toLowerCase() === 'computation')
          || fs.existsSync(path.join(parent, 'manifest.json'))
          || fs.existsSync(path.join(parent, 'execution_status.json'))))) {
      readinessError(`manifest workspace '${relative}' is under a reserved path; use a separate workspace within the run`);
    }
    parent = path.join(parent, segment);
  }
}

export function prepareManifest(input: ExecuteComputationManifestInput): PreparedManifest {
  if (!fs.existsSync(input.manifestPath)) {
    throw notFound(`manifest not found: ${input.manifestPath}`);
  }
  assertNoSymlinkComponents(input.runDir, input.manifestPath, 'manifest_path');
  // Hash the exact bytes that passed schema validation.
  const bytes = fs.readFileSync(input.manifestPath);
  const raw = JSON.parse(bytes.toString('utf8')) as unknown;
  const manifest = assertComputationManifestValid(raw);
  for (const key of ['max_memory_gb', 'max_cpu_cores', 'max_disk_gb']) {
    if ((manifest.computation_budget as Record<string, unknown> | undefined)?.[key] !== undefined) {
      readinessError(`unsupported hard resource constraint: ${key}; native execution enforces direct-child time limits only`);
    }
  }
  const manifestFile = resolveWithinRoot(input.runDir, input.manifestPath, 'manifest_path');
  const workspaceDir = path.dirname(manifestFile);
  assertWorkspaceLocation(input.runDir, workspaceDir);
  checkReviewedFiles(input.projectRoot, input.runDir, workspaceDir, manifest);
  assertDirectory(input.runDir, path.join(input.runDir, 'artifacts'));
  assertDirectory(input.projectRoot, path.join(runDirFor(input.projectRoot, input.runId), 'approvals'));
  assertDirectory(workspaceDir, path.join(workspaceDir, 'logs'));
  if (manifest.preflight) assertDirectory(workspaceDir, path.join(workspaceDir, 'logs/preflight'));
  const dependencies = manifest.dependencies;
  // The runner owns and excludes these paths from production snapshots.
  for (const name of [...(dependencies.lock_files ?? []), ...(dependencies.data_files ?? [])]) {
    const safe = sanitizeRelativePath(name, 'declared workspace input');
    const relative = path.normalize(safe).split(path.sep).join('/').toLowerCase();
    if (relative === 'logs' || relative.startsWith('logs/') || relative === 'execution_status.json') {
      readinessError(`declared input '${name}' conflicts with a runtime-owned path`);
    }
    // A local alias may work here but fail in an archive on another filesystem.
    const file = resolveWithinRoot(workspaceDir, safe, 'declared workspace input');
    assertNoSymlinkComponents(workspaceDir, file, 'declared workspace input');
    if (fs.existsSync(file)) {
      const stored = toPosixRelative(fs.realpathSync.native(workspaceDir), fs.realpathSync.native(file));
      if (stored !== toPosixRelative(workspaceDir, file)) {
        readinessError(`declared input '${name}' must use the stored spelling '${stored}' for portable recovery`);
      }
    }
  }
  assertPackageLocks(dependencies, workspaceDir);
  for (const [index, ref] of (dependencies.external_dependency_refs ?? []).entries()) {
    if (!path.isAbsolute(ref.path)) {
      readinessError('external_dependency_refs paths must be absolute and must not depend on the caller working directory', {
        index,
        external_dependency_path: ref.path,
      });
    }
  }
  const manifestRelativePath = toPosixRelative(input.runDir, input.manifestPath);
  // The runtime itself writes these locations during and after a step.
  // They cannot also be evidence of what that step produced.
  const runFiles = new Set([
    'run_origin.json', 'skill_proposal_v2.json', 'mutation_proposal_repair_v1.json',
    'mutation_proposal_optimize_v1.json', 'mutation_proposal_innovate_v1.json',
    'artifacts/computation_result_v1.json', 'artifacts/verification_subject_computation_result_v1.json',
    'artifacts/verification_subject_verdict_computation_result_v1.json', 'artifacts/verification_coverage_v1.json',
    'artifacts/writing_followup_bridge_v1.json', 'artifacts/review_followup_bridge_v1.json',
  ]);
  const inputFiles = new Set([
    manifestFile, manifest.entry_point.script, ...manifest.steps.map(step => step.script ?? ''),
    ...(dependencies.lock_files ?? []), ...(dependencies.data_files ?? []),
    ...(dependencies.external_dependency_refs ?? []).map(ref => ref.path),
  ].map(name => portableFileKey(path.resolve(workspaceDir, name.trim()))));
  const seenIds = new Set<string>();
  const seenOutputPaths = new Map<string, { id: string; file: string }>();
  const steps: StepCommandPlan[] = manifest.steps.map((step: ComputationManifestV1['steps'][number]) => {
    if (!step.id || step.id === '.' || step.id === '..' || /[\\/\0]/u.test(step.id)) {
      readinessError('step id must be a single nonempty log directory name');
    }
    // All log directories must stay distinct on case-insensitive and
    // Unicode-normalizing filesystems, without changing the step ids.
    const logName = portableFileKey(step.id);
    if (manifest.preflight?.length && logName === 'preflight') {
      readinessError("step id 'preflight' conflicts with the reserved preflight log directory");
    }
    assertDirectory(workspaceDir, path.join(workspaceDir, 'logs', step.id));
    if (seenIds.has(logName)) {
      readinessError(`duplicate step id '${step.id}': log directory names must be unique ignoring case and Unicode normalization`);
    }
    seenIds.add(logName);
    if (!step.script) {
      readinessError(`step '${step.id}' is missing script`);
    }
    const scriptRelativePath = relativeExecutionFile(step.script, `steps.${step.id}.script`);
    const scriptPath = resolveWithinRoot(workspaceDir, scriptRelativePath, `steps.${step.id}.script`);
    assertNoSymlinkComponents(workspaceDir, scriptPath, `steps.${step.id}.script`);
    if (!fs.existsSync(scriptPath) || !fs.statSync(scriptPath).isFile()) {
      readinessError(`step '${step.id}' script must resolve to an existing regular file`);
    }
    const args = (step.args ?? []).map((value: string) => String(value));
    // Step gates bind to the shared approval-gate vocabulary at preparation
    // time: an unknown gate id can never be satisfied at execution time, so
    // accepting it would freeze an unsatisfiable step.
    const gates = step.gates ?? [];
    const seenGates = new Set<string>();
    for (const gateId of gates) {
      if (!APPROVAL_GATE_IDS.includes(gateId)) {
        readinessError(`step '${step.id}' names unknown approval gate '${gateId}'`, {
          known_gate_ids: [...APPROVAL_GATE_IDS],
        });
      }
      if (seenGates.has(gateId)) {
        readinessError(`step '${step.id}' names approval gate '${gateId}' more than once`);
      }
      seenGates.add(gateId);
    }
    const runtimeIdentity = resolveCanonicalNativeRuntime({
      projectRoot: input.projectRoot,
      runDir: input.runDir,
      token: runtimeTokenForTool(step.tool),
    });
    const stepWithEnv = step as typeof step & { env?: Record<string, string> };
    const entryEnv = step.script === manifest.entry_point.script ? (manifest.entry_point.env ?? {}) : {};
    const executionEnvironment = buildProductionEnvironment(runtimeIdentity, stepWithEnv.env ?? entryEnv);
    const argv = buildToolCommand(step.tool, scriptPath, args, runtimeIdentity.canonical_path);
    assertCommandAllowed(argv);
    const expectedOutputs = stepOutputNames(manifest, step).map((output: string) =>
      relativeExecutionFile(output, `steps.${step.id}.expected_outputs`),
    );
    const expectedOutputPaths = expectedOutputs.map((output: string) =>
      resolveWithinRoot(workspaceDir, output, `steps.${step.id}.expected_outputs`),
    );
    for (const [index, outputPath] of expectedOutputPaths.entries()) {
      assertNoSymlinkComponents(
        workspaceDir,
        outputPath,
        `steps.${step.id}.expected_outputs[${index}]`,
        { allowMissingLeaf: true },
      );
      const local = toPosixRelative(workspaceDir, outputPath).toLowerCase();
      const inRun = toPosixRelative(input.runDir, outputPath).toLowerCase();
      if (local === 'logs' || local.startsWith('logs/') || local === 'execution_status.json'
        || local === 'execution_plan_v1.json' || runFiles.has(inRun) || inRun.startsWith('attempts/')
        || inRun.startsWith('artifacts/validation-chain/')) {
        readinessError(`expected output '${expectedOutputs[index]}' conflicts with a runtime-owned path`);
      }
      const key = portableFileKey(outputPath);
      if (inputFiles.has(key)) {
        readinessError(`expected output '${expectedOutputs[index]}' conflicts with a declared input`);
      }
      const previousOwner = seenOutputPaths.get(key);
      if (previousOwner) {
        readinessError(`expected output '${expectedOutputs[index]}' is declared by more than one step`, {
          first_step_id: previousOwner.id,
          second_step_id: step.id,
        });
      }
      seenOutputPaths.set(key, { id: step.id, file: outputPath });
    }
    return {
      id: step.id,
      tool: step.tool,
      argv,
      runtimeIdentity,
      executionEnvironment,
      scriptPath,
      scriptRelativePath,
      expectedOutputs,
      expectedOutputPaths,
      timeoutMinutes: step.timeout_minutes ?? null,
      gates,
    };
  });
  const topLevelOutputs = (manifest.outputs ?? []).map(output => {
    const file = resolveWithinRoot(workspaceDir, relativeExecutionFile(output, 'outputs'), 'outputs');
    if (seenOutputPaths.get(portableFileKey(file))?.file !== file) {
      readinessError(`top-level output '${output}' needs a producing step; list it in that step's expected_outputs`);
    }
    return toPosixRelative(input.runDir, file);
  });
  const entryPointScript = relativeExecutionFile(
    manifest.entry_point.script,
    'entry_point.script',
  );
  const entryPointScriptPath = resolveWithinRoot(workspaceDir, entryPointScript, 'entry_point.script');
  assertNoSymlinkComponents(workspaceDir, entryPointScriptPath, 'entry_point.script');
  if (!fs.existsSync(entryPointScriptPath) || !fs.statSync(entryPointScriptPath).isFile()) {
    readinessError('entry_point.script must resolve to an existing regular file');
  }
  const entries = steps.filter(step => step.scriptRelativePath === entryPointScript);
  if (entries.length !== 1) {
    readinessError(`entry_point.script must identify exactly one executed manifest step; found ${entries.length}`);
  }
  const entry = entries[0]!;
  const args = manifest.entry_point.args ?? [];
  const stepArgs = manifest.steps.find(step => step.id === entry.id)?.args ?? [];
  if ((manifest.entry_point.tool !== undefined && manifest.entry_point.tool !== entry.tool)
    || args.length !== stepArgs.length || args.some((arg, index) => arg !== stepArgs[index])) {
    readinessError('entry_point must match the unique executed step tool and arguments exactly');
  }
  return {
    manifest,
    manifestPath: input.manifestPath,
    manifestRelativePath,
    manifestSha256: createHash('sha256').update(bytes).digest('hex'),
    entryPointScriptPath,
    entryPointScriptRelativePath: entryPointScript,
    runId: input.runId,
    runDir: input.runDir,
    workspaceDir,
    stepOrder: topologicalOrder(manifest.steps),
    steps,
    topLevelOutputs,
    onFailure: manifest.on_failure ?? 'fail-fast',
  };
}
