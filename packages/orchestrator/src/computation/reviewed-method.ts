import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { invalidParams, sortKeysRecursive, type ComputationManifestV1 } from '@nullius/shared';
import { assertNoSymlinkComponents, resolveUnderRoot, resolveWithinRoot, sanitizeRelativePath } from './path-safety.js';
import { sha256File, sha256Text } from './io.js';
import { compileExecutionPlan } from './execution-plan.js';
import { loadStagedIdeaSurfaceFromRunDir } from './staged-idea-artifacts.js';

export function readReviewedMethod(
  project: string, runDir: string, methodPath: string, expectedHash: string, handoffHash: string | undefined,
) {
  if (!methodPath || !path.isAbsolute(methodPath)) throw invalidParams('method_path must be an absolute project-local file');
  const file = resolveWithinRoot(project, methodPath, 'method_path');
  assertNoSymlinkComponents(project, file, 'method_path');
  if (resolveUnderRoot(runDir, file) || !fs.statSync(file).isFile()) throw invalidParams('method_path must be a regular file outside the run');
  const bytes = fs.readFileSync(file);
  if (createHash('sha256').update(bytes).digest('hex') !== expectedHash) throw invalidParams('method_sha256 mismatch');
  let method: Record<string, unknown>;
  try {
    method = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { throw invalidParams('method_path must contain UTF-8 JSON'); }
  if (!handoffHash || method?.handoff_sha256 !== handoffHash) throw invalidParams('method handoff_sha256 mismatch');
  return {
    methodSpec: method,
    reviewed: { path: file, sha256: expectedHash, handoff_sha256: handoffHash },
  };
}

export function checkReviewedFiles(project: string, runDir: string, workspace: string, manifest: ComputationManifestV1) {
  const review = manifest.reviewed_method;
  if (!review) {
    // A staged idea cannot silently downgrade to an unbound manifest.
    if (fs.existsSync(path.join(runDir, 'artifacts', 'idea_handoff_hints_v1.json'))) {
      throw invalidParams('staged idea requires reviewed_method binding');
    }
    return;
  }
  const staged = loadStagedIdeaSurfaceFromRunDir(runDir, project);
  if (review.handoff_sha256 !== staged.hints?.handoff_sha256) throw invalidParams('reviewed handoff mismatch');
  const ref = manifest.dependencies.external_dependency_refs?.find(item => item.sha256 === review.method_sha256);
  if (!ref) throw invalidParams('missing reviewed method reference');
  const { methodSpec, reviewed } = readReviewedMethod(project, runDir, ref.path, ref.sha256, review.handoff_sha256);
  const bundle = parseProviderBackedMethodBundle(methodSpec);
  const { created_at: _timestamp, ...actual } = manifest;
  const planPath = path.join(workspace, 'execution_plan_v1.json');
  assertNoSymlinkComponents(workspace, planPath, 'reviewed plan');
  const { created_at: _planned, ...plan } = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const { created_at: _now, ...derived } = compileExecutionPlan(path.basename(runDir), staged, bundle);
  if (JSON.stringify(sortKeysRecursive(plan)) !== JSON.stringify(sortKeysRecursive(derived))) {
    throw invalidParams('execution plan differs from the reviewed method and handoff');
  }
  const expected = methodManifest(staged.outline.thesis, bundle, reviewed);
  if (JSON.stringify(sortKeysRecursive(actual)) !== JSON.stringify(sortKeysRecursive(expected))) {
    throw invalidParams('manifest does not execute the reviewed method');
  }
  for (const { path: name, sha256 } of review.files) {
    const file = resolveWithinRoot(workspace, name, 'reviewed input');
    assertNoSymlinkComponents(workspace, file, 'reviewed input');
    if (sha256File(file) !== sha256) throw invalidParams(`reviewed file changed: ${name}`);
  }
}

function materializationError(message: string, details: Record<string, unknown> = {}): never {
  throw invalidParams(message, { validation_layer: 'materialization', ...details });
}

export interface ProviderMethodSpecFile {
  path: string;
  content: string;
  executable: boolean;
}

interface ProviderBackedPhase {
  phaseId: string;
  description?: string;
  cwd: string;
  tool: 'python' | 'julia' | 'bash' | 'mathematica';
  script: string;
  args: string[];
  outputs: string[];
  dependsOn: string[];
  timeoutMinutes: number | null;
}

export interface ProviderBackedMethodBundle {
  files: ProviderMethodSpecFile[];
  phases: ProviderBackedPhase[];
  title: string;
  description?: string;
}

function readStringField(record: Record<string, unknown>, field: string, label: string): string {
  const value = record[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    materializationError(`${label} must be a non-empty string`, { field });
  }
  return value.trim();
}

function readRawStringField(record: Record<string, unknown>, field: string, label: string): string {
  const value = record[field];
  if (typeof value !== 'string' || value.length === 0) {
    materializationError(`${label} must be a non-empty string`, { field });
  }
  return value;
}

function toRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    materializationError(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function sanitizeWorkspacePath(relativePath: string, label: string): string {
  if (path.win32.isAbsolute(relativePath.trim())) materializationError(`${label} must be relative`);
  return path.posix.normalize(sanitizeRelativePath(relativePath.replace(/\\/g, '/'), label));
}

function detectPhaseTool(argv0: string): ProviderBackedPhase['tool'] {
  const normalized = argv0;
  if (normalized === 'python3') return 'python';
  if (normalized === 'julia') return 'julia';
  if (normalized === 'bash') return 'bash';
  if (normalized === 'wolframscript') return 'mathematica';
  materializationError('method_spec.run_card backend argv[0] is unsupported for provider-backed materialization', {
    argv0,
  });
}

function prefixWithCwd(cwd: string, relativePath: string, label: string): string {
  const safePath = sanitizeWorkspacePath(relativePath, label);
  if (cwd === '.' || cwd === '') {
    return safePath;
  }
  return sanitizeWorkspacePath(path.posix.join(cwd, safePath), label);
}

export function parseProviderBackedMethodBundle(methodSpec: Record<string, unknown>): ProviderBackedMethodBundle {
  const filesInput = methodSpec.files;
  const runCardInput = methodSpec.run_card;
  if (!Array.isArray(filesInput)) {
    materializationError('method_spec.files must be present for provider-backed materialization');
  }
  const runCard = toRecord(runCardInput, 'method_spec.run_card');
  if (runCard.schema_version !== 2) {
    materializationError('method_spec.run_card.schema_version must be 2 for provider-backed materialization');
  }
  if (runCard.workflow_id !== 'computation') {
    materializationError('method_spec.run_card.workflow_id must be computation for provider-backed materialization');
  }
  const title = readStringField(runCard, 'title', 'method_spec.run_card.title');
  const descriptionValue = runCard.description;
  const description = typeof descriptionValue === 'string' && descriptionValue.trim().length > 0
    ? descriptionValue.trim()
    : undefined;
  const files = filesInput.map((entry, index) => {
    const record = toRecord(entry, `method_spec.files[${index}]`);
    const filePath = sanitizeWorkspacePath(
      readStringField(record, 'path', `method_spec.files[${index}].path`),
      `method_spec.files[${index}].path`,
    );
    const content = readRawStringField(record, 'content', `method_spec.files[${index}].content`);
    const executable = record.executable === true;
    return { path: filePath, content, executable };
  });
  const phasesInput = runCard.phases;
  if (!Array.isArray(phasesInput) || phasesInput.length === 0) {
    materializationError('method_spec.run_card.phases must contain at least one phase');
  }
  const phases = phasesInput.map((entry, index) => {
    const record = toRecord(entry, `method_spec.run_card.phases[${index}]`);
    const backend = toRecord(record.backend, `method_spec.run_card.phases[${index}].backend`);
    const unsupported = [
      ...Object.keys(backend).filter(key => !['kind', 'argv', 'cwd', 'timeout_seconds'].includes(key)),
      ...Object.keys(record).filter(key => !['phase_id', 'backend', 'outputs', 'description', 'depends_on'].includes(key)),
    ];
    if (unsupported.length) materializationError(`unsupported execution settings: ${unsupported.join(', ')}`);
    if (backend.kind !== 'shell') {
      materializationError('method_spec.run_card phases must use shell backends for provider-backed materialization', {
        phase_index: index,
        backend_kind: backend.kind,
      });
    }
    const argv = backend.argv;
    if (!Array.isArray(argv) || argv.some(item => typeof item !== 'string' || item.trim().length === 0)) {
      materializationError('method_spec.run_card backend argv must be a non-empty string array', {
        phase_index: index,
      });
    }
    if (argv.length < 2) {
      materializationError('method_spec.run_card backend argv must include interpreter and script path', {
        phase_index: index,
      });
    }
    const cwdValue = backend.cwd;
    const cwd = cwdValue === undefined ? '.' : readStringField(backend, 'cwd', `method_spec.run_card.phases[${index}].backend.cwd`);
    const safeCwd = sanitizeWorkspacePath(cwd, `method_spec.run_card.phases[${index}].backend.cwd`);
    if (safeCwd !== '.') materializationError('reviewed phases must run from the computation workspace');
    const tool = detectPhaseTool(argv[0]!);
    const script = prefixWithCwd(
      safeCwd,
      readStringField({ script: argv[1] }, 'script', `method_spec.run_card.phases[${index}].backend.argv[1]`),
      `method_spec.run_card.phases[${index}].backend.argv[1]`,
    );
    const outputsInput = record.outputs;
    if (!Array.isArray(outputsInput) || outputsInput.length === 0) {
      materializationError('method_spec.run_card phase outputs must be a non-empty string array', {
        phase_index: index,
      });
    }
    const outputs = outputsInput.map((output, outputIndex) => {
      if (typeof output !== 'string' || output.trim().length === 0) {
        materializationError('method_spec.run_card phase outputs must be non-empty strings', {
          phase_index: index,
          output_index: outputIndex,
        });
      }
      return prefixWithCwd(safeCwd, output, `method_spec.run_card.phases[${index}].outputs[${outputIndex}]`);
    });
    const dependsOnInput = record.depends_on;
    if (dependsOnInput !== undefined && !Array.isArray(dependsOnInput)) {
      materializationError('method_spec.run_card depends_on must be a list');
    }
    const dependsOn = Array.isArray(dependsOnInput)
      ? dependsOnInput.map((dep, depIndex) => {
        if (typeof dep !== 'string' || dep.trim().length === 0) {
          materializationError('method_spec.run_card depends_on must contain non-empty strings', {
            phase_index: index,
            depends_on_index: depIndex,
          });
        }
        return dep.trim();
      })
      : [];
    const timeoutSeconds = backend.timeout_seconds;
    if (timeoutSeconds !== undefined && (typeof timeoutSeconds !== 'number' || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)) {
      materializationError('method timeout must be positive');
    }
    if (typeof timeoutSeconds === 'number' && timeoutSeconds < .001) materializationError('minimum supported timeout is 1 ms');
    const timeoutMinutes = typeof timeoutSeconds === 'number'
      ? timeoutSeconds / 60
      : null;
    const descriptionValue = record.description;
    return {
      phaseId: readStringField(record, 'phase_id', `method_spec.run_card.phases[${index}].phase_id`),
      description: typeof descriptionValue === 'string' && descriptionValue.trim().length > 0
        ? descriptionValue.trim()
        : undefined,
      cwd: safeCwd,
      tool,
      script,
      args: argv.slice(2),
      outputs,
      dependsOn,
      timeoutMinutes,
    };
  });
  const ids = new Set(phases.map(phase => phase.phaseId));
  if (ids.size !== phases.length || [...ids].some(id => id === '..' || id === '.' || /[\\/\0]/u.test(id))) {
    materializationError('method requires unique, safe phase ids');
  }
  const outputs = phases.flatMap(phase => phase.outputs);
  if (new Set(outputs).size !== outputs.length) materializationError('method requires unique output paths');
  return { files, phases, title, description };
}

function methodSteps(bundle: ProviderBackedMethodBundle) {
  return bundle.phases.map(phase => ({
      id: phase.phaseId,
      description: phase.description ?? phase.phaseId,
      tool: phase.tool,
      script: phase.script,
      args: [...phase.args],
      expected_outputs: [...phase.outputs],
      ...(phase.dependsOn.length > 0 ? { depends_on: [...phase.dependsOn] } : {}),
      ...(phase.timeoutMinutes ? { timeout_minutes: phase.timeoutMinutes } : {}),
    }));
}

export function methodManifest(
  objective: string, bundle: ProviderBackedMethodBundle,
  reviewed?: { path: string; sha256: string; handoff_sha256: string },
) {
  const tools = new Set(bundle.phases.map(phase => phase.tool));
  return {
    schema_version: 1,
    title: objective,
    description: [bundle.description, reviewed ? 'Reviewed computation method.' : 'Supplied computation method.'].filter(Boolean).join('\n\n'),
    entry_point: {
      script: bundle.phases[0]!.script,
      tool: bundle.phases[0]!.tool,
      args: [...bundle.phases[0]!.args],
    },
    steps: methodSteps(bundle),
    environment: {
      ...(tools.has('python') ? { python_version: '3.11' } : {}),
      ...(tools.has('julia') ? { julia_version: '1.9' } : {}),
      platform: 'any',
      notes: 'Execution is provider-backed from the staged method bundle; orchestrator only materializes the run-local manifest.',
    },
    ...(reviewed ? {
      reviewed_method: {
        handoff_sha256: reviewed.handoff_sha256,
        method_sha256: reviewed.sha256,
        files: bundle.files.map(file => ({ path: file.path, sha256: sha256Text(file.content) })),
      },
    } : {}),
    dependencies: reviewed ? {
      external_dependency_refs: [{ path: reviewed.path, sha256: reviewed.sha256 }],
      data_files: ['execution_plan_v1.json', ...bundle.files.map(file => file.path)],
    } : {},
    computation_budget: {
      estimated_runtime_minutes: bundle.phases.length,
      max_runtime_minutes: Math.max(
        bundle.phases.length,
        bundle.phases.reduce((sum, phase) => sum + (phase.timeoutMinutes ?? 1), 0),
      ),
      notes: 'Budget applies to the provider-backed execution bundle materialized from the staged method bundle.',
    },
    outputs: [...new Set(bundle.phases.flatMap(phase => phase.outputs))],
  };
}
