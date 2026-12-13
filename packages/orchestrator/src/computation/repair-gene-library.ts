import { runDirFor } from '../run-paths.js';
import { shortId } from '@nullius/shared';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GeneV1, MutationProposalV1 } from '@nullius/shared';
import { makeRunArtifactUri } from './artifact-refs.js';
import { resolveEvidencePath } from '../run-directories.js';
import { createMemoryGraph } from '@nullius/shared';
import type { ComputationResultV1 } from '@nullius/shared';
import { type proposalSupport, matchingExecutions, readExecutionHistory, type ExecutionHistory } from './execution-history.js';
import { sha256Text, writeJsonAtomic } from './io.js';
import { mutationProposalFingerprint, shouldSuppressProposal } from '../proposal-decisions.js';

interface GeneLibraryV1 {
  schema_version: 1;
  genes: GeneV1[];
}

function geneLibraryPath(projectRoot: string): string {
  return resolveEvidencePath(projectRoot, '.nullius/gene_library_v1.json');
}

function defaultGeneLibrary(): GeneLibraryV1 {
  return {
    schema_version: 1,
    genes: [],
  };
}

function readGeneLibrary(projectRoot: string): GeneLibraryV1 {
  const filePath = geneLibraryPath(projectRoot);
  if (!fs.existsSync(filePath)) {
    return defaultGeneLibrary();
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as GeneLibraryV1;
}

function writeGeneLibrary(projectRoot: string, payload: GeneLibraryV1): void {
  writeJsonAtomic(geneLibraryPath(projectRoot), payload);
}

function proposalArtifactPath(projectRoot: string, runId: string): string {
  return path.join(runDirFor(projectRoot, runId), 'mutation_proposal_repair_v1.json');
}

function repairStrategy(): MutationProposalV1['strategy'] {
  return {
    rigor: 0.85,
    creativity: 0.2,
    verbosity: 0.4,
    risk_tolerance: 0.15,
    obedience: 0.95,
  };
}

function buildGene(params: {
  signalKey: string;
  signals: string[];
  summary: string;
  sources: string[];
}): GeneV1 {
  const createdAt = new Date().toISOString();
  const [firstSignal, ...restSignals] = params.signals;
  if (!firstSignal) {
    throw new Error('repair gene requires at least one signal');
  }
  return {
    gene_id: `gene_auto_${params.signalKey}`,
    name: `repair-${params.signalKey}`,
    description: `Local repair gene derived from repeated failed compute signals: ${params.summary}`,
    signals_match: [firstSignal, ...restSignals],
    target_scope: 'run-local/computation/**',
    mutation_type: 'repair',
    validation: [
      'Review the cited input and failed step. Identify a check that distinguishes the proposed cause from a competing explanation before any trial.',
      ...params.sources,
    ],
    origin: 'auto_gene',
    max_files: 3,
    total_uses: 0,
    success_count: 0,
    last_used: null,
    created_at: createdAt,
    node_id: null,
  };
}

export async function maybeGenerateRepairProposal(params: {
  projectRoot: string;
  runId: string;
  signals: string[];
  computationResult: ComputationResultV1;
  history?: ExecutionHistory;
}): Promise<{
  proposalPath: string;
  proposal: MutationProposalV1;
  suppressed?: false;
} | {
  suppressed: true;
  proposalFingerprint: string;
  priorProposalId: string;
  decision: string;
} | null> {
  if (params.computationResult.execution_status !== 'failed') {
    return null;
  }

  const graph = createMemoryGraph({ dbPath: path.join(params.projectRoot, '.nullius', 'memory-graph.sqlite') });
  const matches = matchingExecutions(params.history ?? readExecutionHistory(params.projectRoot), params.computationResult)
    .filter(row => row.computationResult.failure_reason === params.computationResult.failure_reason);
  const current = matches.find(row => row.runId === params.runId);
  if (matches.length < 2 || !current) return null;
  const signals = [...params.signals, `workflow_signature:${current.workflowSignature}`];

  const geneLibrary = readGeneLibrary(params.projectRoot);
  let gene = geneLibrary.genes.find((candidate) => JSON.stringify(candidate.signals_match) === JSON.stringify(signals));
  if (!gene) {
    gene = buildGene({
      signalKey: sha256Text(JSON.stringify(signals)),
      signals,
      summary: params.computationResult.failure_reason ?? params.computationResult.summary,
      sources: matches.flatMap(row => [row.computationResult.manifest_ref.uri,
        makeRunArtifactUri(row.runId, 'artifacts/computation_result_v1.json')]),
    });
    const nodeId = await graph.addNode({
      node_type: 'gene',
      track: 'b',
      payload: {
        gene_id: gene.gene_id,
        name: gene.name,
        description: gene.description,
        signals_match: gene.signals_match,
        target_scope: gene.target_scope,
        mutation_type: gene.mutation_type,
        validation: gene.validation,
        origin: gene.origin,
      },
      decay_ts: null,
      weight: 1,
    });
    gene = { ...gene, node_id: nodeId };
    writeGeneLibrary(params.projectRoot, {
      schema_version: 1,
      genes: [...geneLibrary.genes, gene],
    });
  }

  const proposal: MutationProposalV1 = {
    proposal_id: `mp_${shortId()}`,
    mutation_type: 'repair',
    gene_id: gene.gene_id,
    signals,
    strategy: repairStrategy(),
    gate_level: 'A1',
    status: 'proposed',
    run_id: params.runId,
    created_at: new Date().toISOString(),
  };
  const proposalFingerprint = mutationProposalFingerprint(proposal);
  const suppression = shouldSuppressProposal({
    projectRoot: params.projectRoot,
    proposalKind: 'repair',
    proposalFingerprint,
  });
  if (suppression.suppressed) {
    return {
      suppressed: true,
      proposalFingerprint,
      priorProposalId: suppression.decision!.proposal_id,
      decision: suppression.decision!.decision,
    };
  }

  const artifactPath = proposalArtifactPath(params.projectRoot, params.runId);
  writeJsonAtomic(artifactPath, proposal);
  return {
    proposalPath: artifactPath,
    proposal,
  };
}

// A recorded tally is not independent evidence of benefit. Without
// trials, even a nonzero historical confidence is at most a prior.
export function repairEvidence(projectRoot: string, proposal: MutationProposalV1, support: ReturnType<typeof proposalSupport>) {
  const file = '.nullius/gene_library_v1.json';
  const genes = readGeneLibrary(projectRoot).genes.filter(item => item.gene_id === proposal.gene_id);
  const gene = genes.length === 1 ? genes[0] : null;
  const trials = gene?.total_uses;
  const successes = gene?.success_count;
  const counts = typeof trials === 'number' && Number.isSafeInteger(trials) && trials >= 0
    && typeof successes === 'number' && Number.isSafeInteger(successes) && successes >= 0 && successes <= trials
    ? { successes, trials } : null;
  return {
    source: file, recorded_counts: counts,
    recorded_success_rate: counts?.trials ? counts.successes / counts.trials : null,
    benefit: 'unknown', check_status: 'project_specific_check_required',
    evidence_refs: support?.observations.flatMap(row => [row.computationResult.manifest_ref.uri,
      makeRunArtifactUri(row.runId, 'artifacts/computation_result_v1.json')]) ?? [],
  };
}
