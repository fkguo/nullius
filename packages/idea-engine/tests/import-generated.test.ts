import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { IdeaEngineRpcService } from '../src/service/rpc-service.js';
import { RpcError } from '../src/service/errors.js';
import { payloadHash } from '../src/hash/payload-hash.js';

const PROMPT_SNAPSHOT_CONTENT = 'rendered generation prompt for the regression tension burst';
const PROMPT_SNAPSHOT_HASH = `sha256:${createHash('sha256').update(PROMPT_SNAPSHOT_CONTENT, 'utf8').digest('hex')}`;

/** Deterministic engine-alphabet id sequence: t0000001, t0000002, ... */
function makeIdSequence(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `t${String(counter).padStart(7, '0')}`;
  };
}

function makeService(rootDir: string): IdeaEngineRpcService {
  return new IdeaEngineRpcService({ createId: makeIdSequence(), rootDir });
}

function initCampaign(
  service: IdeaEngineRpcService,
  budgetOverrides: Record<string, number> = {},
): string {
  const result = service.handle('campaign.init', {
    budget: {
      max_cost_usd: 100.0,
      max_nodes: 100,
      max_steps: 100,
      max_tokens: 100_000,
      max_wall_clock_s: 100_000,
      ...budgetOverrides,
    },
    charter: {
      approval_gate_ref: 'gate://a0.1',
      campaign_name: 'import-generated',
      domain: 'test-domain',
      scope: 'generation import regression fixture',
    },
    idempotency_key: 'init-key',
    seed_pack: {
      seeds: [
        { content: 'seed-one', seed_type: 'text', source_uris: ['https://example.com/seed-1'] },
      ],
    },
  });
  return String(result.campaign_id);
}

const URI_A = 'https://example.com/paper-a';
const URI_B = 'https://example.com/paper-b';

function saturatedCoverage(nodeId: string): Record<string, unknown> {
  return {
    status: 'saturated',
    survey_ref: `project://artifacts/literature/${nodeId}-literature_survey_v1.json#sha256:${'c'.repeat(64)}`,
    close_prior_matrix_ref: `project://artifacts/literature/${nodeId}-close-prior-matrix.json#sha256:${'d'.repeat(64)}`,
  };
}

function tensionCandidate(): Record<string, unknown> {
  return {
    card_fields: {
      claims: [
        {
          claim_text: 'source A and source B disagree on the magnitude of effect X',
          evidence_uris: [URI_A, URI_B],
          support_type: 'literature',
        },
        {
          claim_text: 'the proposed mechanism would separate the two accounts',
          support_type: 'llm_inference',
          verification_plan: 'run the bounded first check and compare against both sources',
          evidence_uris: [],
        },
      ],
      minimal_compute_plan: [
        { estimated_difficulty: 'moderate', method: 'toy estimate', step: 'bounded first check separating the two accounts' },
      ],
      required_observables: ['discriminating-observable-1'],
      testable_hypotheses: ['under condition Z the two accounts predict opposite signs'],
    },
    dedup: {
      decision: 'unique',
      method: 'charngram-cosine-v1',
      nearest_similarity: 0.31,
    },
    novelty_delta: {
      closest_prior: URI_A,
      delta_type: 'new_mechanism',
      falsifiable_delta_statement: 'unlike the closest prior, predicts a sign flip under condition Z; absence of the flip kills the idea',
      overlap_summary: 'both study effect X in the same regime',
    },
    provenance: {
      evidence_uris_used: [URI_A, URI_B],
      operator_family: 'LiteratureMining',
      operator_id: 'litmine.tension_resolution.v1',
      origin: {
        model: 'test-generator-model',
        prompt_hash: PROMPT_SNAPSHOT_HASH,
        role: 'Generator',
        temperature: 0.7,
        timestamp: '2026-07-06T00:00:00Z',
      },
      parent_node_ids: [],
      prompt_snapshot_hash: PROMPT_SNAPSHOT_HASH,
      trace_inputs: {
        anchor: {
          kind: 'tension',
          ref_keys: ['refA', 'refB'],
          statement: 'A and B disagree on the magnitude of effect X',
        },
        retrieval_receipts: [
          { source: 'literature_survey_v1#papers/refA', uri: URI_A },
          { source: 'literature_survey_v1#papers/refB', uri: URI_B },
        ],
      },
      trace_params: { operator_contract: 'litmine.v1' },
    },
    rationale_draft: {
      kill_criteria: ['the discriminating observable shows no difference between accounts'],
      rationale: 'The two accounts of effect X disagree; a mechanism with a bounded discriminating check would resolve the tension.',
      risks: ['the bounded check may not separate the two accounts'],
      title: 'Resolve the anchored X tension',
    },
    target_admission_route: 'open_problem',
  };
}

function validPack(campaignId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    campaign_id: campaignId,
    candidates: [tensionCandidate()],
    created_at: '2026-07-06T00:00:00Z',
    evidence_snapshot: {
      survey_artifact_ref: 'file:///tmp/survey-artifact.json',
      survey_content_hash: `sha256:${'c'.repeat(64)}`,
    },
    prompt_snapshots: [
      { content: PROMPT_SNAPSHOT_CONTENT, hash: PROMPT_SNAPSHOT_HASH },
    ],
    rejected_candidates: [
      { reason: 'embedding dedup >= 0.95 against an active node', summary: 'near-duplicate of an existing thesis' },
    ],
    trigger: { artifact_ref: 'file:///tmp/survey-artifact.json', kind: 'survey_updated' },
    ...overrides,
  };
}

/** A second, textually distinct tension candidate (passes the intra-pack backstop). */
function secondTensionCandidate(): Record<string, unknown> {
  const candidate = tensionCandidate();
  const draft = candidate.rationale_draft as Record<string, unknown>;
  draft.title = 'Bound the second anchored discrepancy';
  draft.rationale = 'A separate recorded discrepancy admits a different bounded discriminating check with its own kill criterion.';
  const inputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
  (inputs.anchor as Record<string, unknown>).statement = 'C and D disagree on the sign of effect Y';
  return candidate;
}

/** Bind an unstamped fixture once, so an exact retry keeps the original comparison. */
function bindPack(service: IdeaEngineRpcService, campaignId: string, pack: Record<string, unknown>) {
  const nodesHash = payloadHash(service.node.store.loadNodes(campaignId));
  for (const { dedup, ...content } of pack.candidates as Array<Record<string, unknown>>) {
    const record = dedup as Record<string, unknown>;
    if (!('candidate_hash' in record || 'nodes_hash' in record)) {
      record.candidate_hash = payloadHash(content);
      record.nodes_hash = nodesHash;
    }
  }
  return pack;
}

function importPack(
  service: IdeaEngineRpcService,
  campaignId: string,
  pack: Record<string, unknown>,
  key = 'import-key-1',
): Record<string, unknown> {
  return service.handle('node.import_generated', {
    campaign_id: campaignId,
    idempotency_key: key,
    pack: bindPack(service, campaignId, pack),
  });
}

function expectRpcError(fn: () => unknown, code: number, reason: string): RpcError {
  try {
    fn();
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    expect(error.code).toBe(code);
    expect(error.data.reason).toBe(reason);
    return error;
  }
  throw new Error(`expected RpcError ${code}/${reason}`);
}

function mutateCandidate(pack: Record<string, unknown>, mutate: (candidate: Record<string, unknown>) => void): Record<string, unknown> {
  const candidate = (pack.candidates as Array<Record<string, unknown>>)[0]!;
  mutate(candidate);
  return pack;
}

interface IdemRecord {
  created_at: string;
  payload_hash: string;
  response: { kind: string; payload: Record<string, unknown> };
  state: string;
}

function idemPath(service: IdeaEngineRpcService, campaignId: string): string {
  return service.node.store.campaignIdempotencyPath(campaignId);
}

function loadIdem(service: IdeaEngineRpcService, campaignId: string): Record<string, IdemRecord> {
  return JSON.parse(readFileSync(idemPath(service, campaignId), 'utf8')) as Record<string, IdemRecord>;
}

function reopenPrepared(service: IdeaEngineRpcService, campaignId: string, key: string): IdemRecord {
  const records = loadIdem(service, campaignId);
  const record = records[`node.import_generated:${key}`]!;
  record.state = 'prepared';
  writeFileSync(idemPath(service, campaignId), `${JSON.stringify(records, null, 2)}\n`, 'utf8');
  return record;
}

function removeNodeFromStore(service: IdeaEngineRpcService, campaignId: string, nodeId: string): void {
  const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
  delete nodes[nodeId];
  service.node.store.saveNodes(campaignId, nodes);
}

function stripCreateLogLines(service: IdeaEngineRpcService, campaignId: string, nodeId: string): void {
  const logPath = service.node.store.nodesLogPath(campaignId);
  const kept = readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(line => line.trim().length > 0)
    .filter(line => {
      const entry = JSON.parse(line) as Record<string, unknown>;
      return !(entry.mutation === 'create' && entry.node_id === nodeId);
    });
  writeFileSync(logPath, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8');
}

function setNodesUsed(service: IdeaEngineRpcService, campaignId: string, value: number): void {
  const campaign = service.node.store.loadCampaign<Record<string, unknown> & { campaign_id: string }>(campaignId)!;
  (campaign.usage as Record<string, number>).nodes_used = value;
  service.node.store.saveCampaign(campaign);
}

function artifactPathFromRef(service: IdeaEngineRpcService, ref: string): string {
  return service.node.store.artifactPathFromRef(ref);
}

function archiveNode(service: IdeaEngineRpcService, campaignId: string, nodeId: string): void {
  const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
  nodes[nodeId]!.lifecycle_state = 'archived';
  service.node.store.saveNodes(campaignId, nodes);
}

describe('node.import_generated', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  function freshService(): IdeaEngineRpcService {
    const dir = mkdtempSync(join(tmpdir(), 'idea-import-'));
    tempDirs.push(dir);
    return makeService(dir);
  }

  it('imports a tension-anchored candidate end to end (provenance, artifact, log, usage)', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const pack = validPack(campaignId);
    const result = importPack(service, campaignId, pack);

    expect(result.imported_count).toBe(1);
    expect(result.rejected_count).toBe(1);
    const entry = (result.imported as Array<Record<string, unknown>>)[0]!;
    const nodeId = String(entry.node_id);
    expect(entry.operator_family).toBe('LiteratureMining');

    const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
    const node = nodes[nodeId]!;
    expect(node.posterior).toBeNull();
    expect(node.grounding_audit).toBeNull();
    expect(node.lifecycle_state).toBe('candidate');
    expect(node.lifecycle_reason).toBeNull();
    expect(node.parent_node_ids).toEqual([]);
    expect(node.operator_id).toBe('litmine.tension_resolution.v1');
    const trace = node.operator_trace as Record<string, unknown>;
    const inputs = trace.inputs as Record<string, unknown>;
    expect((inputs.trigger as Record<string, unknown>).kind).toBe('survey_updated');
    expect(inputs.pack_artifact).toBe(result.pack_artifact_ref);
    expect((inputs.anchor as Record<string, unknown>).kind).toBe('tension');
    const params = trace.params as Record<string, unknown>;
    const formalization = params.formalization as Record<string, unknown>;
    expect(formalization.mode).toBe('explain_then_formalize_deterministic_v1');
    expect(formalization.source_artifact).toBe('rationale_draft');
    expect(String(formalization.rationale_hash)).toMatch(/^sha256:[a-f0-9]{64}$/);
    // engine-injected audit surface on the NODE, not only the archived pack
    expect(inputs.target_admission_route).toBe('open_problem');
    expect((inputs.dedup as Record<string, unknown>).decision).toBe('unique');
    expect((inputs.novelty_delta as Record<string, unknown>).delta_type).toBe('new_mechanism');
    const card = node.idea_card as Record<string, unknown>;
    expect(String(card.thesis_statement)).toContain('Resolve the anchored X tension');
    // the novelty delta enters the card as an auditable llm_inference claim
    const claims = card.claims as Array<Record<string, unknown>>;
    expect(claims).toHaveLength(3);
    const deltaClaim = claims[2]!;
    expect(deltaClaim.support_type).toBe('llm_inference');
    expect(String(deltaClaim.claim_text)).toContain('Novelty delta vs closest prior');
    expect(deltaClaim.evidence_uris).toEqual([URI_A]);

    // pack artifact archived verbatim, including the operator's own rejects
    expect(String(result.pack_artifact_ref)).toMatch(/^project:\/\/.+#sha256:[a-f0-9]{64}$/);
    expect(String(result.pack_artifact_ref)).not.toContain('/Users/');
    expect(String(result.pack_artifact_ref)).not.toContain('file://');
    expect(String(result.pack_artifact_ref)).toContain(String(result.pack_hash));
    const artifactFile = artifactPathFromRef(service, String(result.pack_artifact_ref));
    expect(existsSync(artifactFile)).toBe(true);
    const archive = JSON.parse(readFileSync(artifactFile, 'utf8')) as Record<string, unknown>;
    expect(archive.pack_hash).toBe(result.pack_hash);
    expect((archive.pack as Record<string, unknown>).rejected_candidates).toEqual(pack.rejected_candidates);
    const assembled = (archive.engine_assembled as Record<string, unknown>).nodes as Record<string, unknown>;
    expect(Object.keys(assembled)).toEqual([nodeId]);

    // node log carries exactly one create entry for the imported node
    const logLines = readFileSync(service.node.store.nodesLogPath(campaignId), 'utf8')
      .split('\n').filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as Record<string, unknown>);
    const createEntries = logLines.filter(line => line.mutation === 'create' && line.node_id === nodeId);
    expect(createEntries).toHaveLength(1);
    expect(createEntries[0]!.method).toBe('node.import_generated');

    // usage: nodes consumed, steps NOT consumed
    const status = service.handle('campaign.status', { campaign_id: campaignId });
    expect(status.node_count).toBe(2);
    const snapshot = status.budget_snapshot as Record<string, unknown>;
    expect(snapshot.nodes_used).toBe(2);
    expect(snapshot.steps_used).toBe(0);
  });

  it('generated nodes satisfy the promote formalization gate once evaluation artifacts arrive', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const result = importPack(service, campaignId, validPack(campaignId));
    const nodeId = String((result.imported as Array<Record<string, unknown>>)[0]!.node_id);

    const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
    nodes[nodeId]!.grounding_audit = {
      failures: [],
      folklore_risk_score: 0.1,
      status: 'pass',
      timestamp: '2026-07-06T00:00:00Z',
    };
    service.node.store.saveNodes(campaignId, nodes);
    service.handle('node.set_lifecycle', {
      campaign_id: campaignId,
      idempotency_key: 'review-1',
      lifecycle_state: 'admission_review',
      node_id: nodeId,
    });
    service.handle('node.set_posterior', {
      campaign_id: campaignId,
      idempotency_key: 'posterior-1',
      literature_coverage: saturatedCoverage(nodeId),
      node_id: nodeId,
      posterior: {
        assessment_scope: 'scientific_merit',
        reviewed_revision: service.handle('node.get', { campaign_id: campaignId, node_id: nodeId }).revision,
        evidence_count: 2, value: 0.7,
      },
    });

    const promoted = service.handle('node.promote', {
      campaign_id: campaignId,
      idempotency_key: 'promote-1',
      node_id: nodeId,
    });
    expect(String(promoted.handoff_artifact_ref)).toContain('handoff');
  });

  it('replays the identical import without re-importing and rejects key reuse with a different pack', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const original = validPack(campaignId);
    const first = importPack(service, campaignId, original);
    const again = importPack(service, campaignId, original);
    expect((again.idempotency as Record<string, unknown>).is_replay).toBe(true);
    expect(again.imported).toEqual(first.imported);
    expect(Object.keys(service.node.store.loadNodes(campaignId))).toHaveLength(2);

    const conflicting = structuredClone(original);
    (conflicting.trigger as Record<string, unknown>).kind = 'manual';
    delete (conflicting.trigger as Record<string, unknown>).artifact_ref;
    expectRpcError(
      () => importPack(service, campaignId, conflicting),
      -32002,
      'idempotency_key_conflict',
    );
  });

  it('checks both the pack and assembled archive on a committed replay', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const pack = validPack(campaignId);
    const first = importPack(service, campaignId, pack);
    const path = artifactPathFromRef(service, String(first.pack_artifact_ref));
    const original = readFileSync(path);
    for (const field of ['pack', 'engine_assembled', 'missing']) {
      if (field === 'missing') {
        unlinkSync(path);
      } else {
        const archive = JSON.parse(original.toString());
        archive[field].tampered = true;
        writeFileSync(path, JSON.stringify(archive));
      }
      const before = campaignBytes(service, campaignId);
      expectRpcError(() => importPack(service, campaignId, pack), -32603, 'import_recovery_conflict');
      expect(campaignBytes(service, campaignId)).toEqual(before);
      writeFileSync(path, original);
    }
    expect(importPack(service, campaignId, pack)).toMatchObject({
      archive_hash: first.archive_hash, imported: first.imported, idempotency: { is_replay: true },
    });
  });

  it('preserves historical file:// generation evidence during a replay attempt', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const pack = validPack(campaignId);
    const first = importPack(service, campaignId, pack);
    const portableRef = String(first.pack_artifact_ref);
    const artifactFile = artifactPathFromRef(service, portableRef);
    const legacyRef = pathToFileURL(join('/Users/old-machine/moved-project/idea-store/campaigns', campaignId, 'artifacts/generation', basename(artifactFile))).href;
    const nodeId = String((first.imported as Array<Record<string, unknown>>)[0]!.node_id);

    service.handle('node.set_lifecycle', {
      campaign_id: campaignId,
      idempotency_key: 'review-before-legacy-migration',
      lifecycle_state: 'admission_review',
      node_id: nodeId,
    });
    service.handle('node.set_posterior', {
      campaign_id: campaignId,
      idempotency_key: 'posterior-before-legacy-migration',
      literature_coverage: saturatedCoverage(nodeId),
      node_id: nodeId,
      posterior: {
        assessment_scope: 'scientific_merit',
        reviewed_revision: service.handle('node.get', { campaign_id: campaignId, node_id: nodeId }).revision,
        evidence_count: 1, value: 0.51,
      },
    });

    const archive = JSON.parse(readFileSync(artifactFile, 'utf8')) as Record<string, unknown>;
    const assembled = (archive.engine_assembled as Record<string, unknown>).nodes as Record<string, Record<string, unknown>>;
    const archivedInputs = (assembled[nodeId]!.operator_trace as Record<string, unknown>).inputs as Record<string, unknown>;
    archivedInputs.pack_artifact = legacyRef;
    const legacyArchiveHash = payloadHash(archive);
    writeFileSync(artifactFile, JSON.stringify(archive, null, 2), 'utf8');

    const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
    const nodeInputs = (nodes[nodeId]!.operator_trace as Record<string, unknown>).inputs as Record<string, unknown>;
    nodeInputs.pack_artifact = legacyRef;
    service.node.store.saveNodes(campaignId, nodes);

    const logPath = service.node.store.nodesLogPath(campaignId);
    writeFileSync(logPath, readFileSync(logPath, 'utf8').replaceAll(portableRef, legacyRef), 'utf8');

    const idem = loadIdem(service, campaignId);
    const record = idem['node.import_generated:import-key-1']!;
    record.response.payload.pack_artifact_ref = legacyRef;
    record.response.payload.archive_hash = legacyArchiveHash;
    (record.response.payload.idempotency as Record<string, unknown>).is_replay = false;
    writeFileSync(idemPath(service, campaignId), `${JSON.stringify(idem, null, 2)}\n`, 'utf8');

    const snapshot = () => [artifactFile, service.node.store.nodesLatestPath(campaignId),
      service.node.store.nodesLogPath(campaignId), idemPath(service, campaignId)].map(file => readFileSync(file));
    const before = snapshot();
    expect(() => importPack(service, campaignId, pack)).toThrow();
    expect(snapshot()).toEqual(before);
  });

  it('does not write through a link left at the old fixed node-log staging name during legacy migration', () => {
    const service = freshService();
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'idea-engine-import-outside-')));
    tempDirs.push(outside);
    const campaignId = initCampaign(service);
    const pack = validPack(campaignId);
    const first = importPack(service, campaignId, pack);
    const portableRef = String(first.pack_artifact_ref);
    const artifactFile = artifactPathFromRef(service, portableRef);
    const legacyRef = pathToFileURL(join('/Users/old-machine/moved-project/idea-store/campaigns', campaignId, 'artifacts/generation', basename(artifactFile))).href;
    const nodeId = String((first.imported as Array<Record<string, unknown>>)[0]!.node_id);

    const archive = JSON.parse(readFileSync(artifactFile, 'utf8')) as Record<string, unknown>;
    const assembled = (archive.engine_assembled as Record<string, unknown>).nodes as Record<string, Record<string, unknown>>;
    ((assembled[nodeId]!.operator_trace as Record<string, unknown>).inputs as Record<string, unknown>).pack_artifact = legacyRef;
    const legacyArchiveHash = payloadHash(archive);
    writeFileSync(artifactFile, JSON.stringify(archive, null, 2), 'utf8');

    const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
    ((nodes[nodeId]!.operator_trace as Record<string, unknown>).inputs as Record<string, unknown>).pack_artifact = legacyRef;
    service.node.store.saveNodes(campaignId, nodes);

    const logPath = service.node.store.nodesLogPath(campaignId);
    writeFileSync(logPath, readFileSync(logPath, 'utf8').replaceAll(portableRef, legacyRef), 'utf8');

    const idem = loadIdem(service, campaignId);
    const record = idem['node.import_generated:import-key-1']!;
    record.response.payload.pack_artifact_ref = legacyRef;
    record.response.payload.archive_hash = legacyArchiveHash;
    (record.response.payload.idempotency as Record<string, unknown>).is_replay = false;
    writeFileSync(idemPath(service, campaignId), `${JSON.stringify(idem, null, 2)}\n`, 'utf8');

    // The node log used to be rewritten through `${logPath}.tmp`.
    const victim = join(outside, 'victim.jsonl');
    writeFileSync(victim, 'ORIGINAL', 'utf8');
    symlinkSync(victim, `${logPath}.tmp`);

    const snapshot = () => [artifactFile, service.node.store.nodesLatestPath(campaignId),
      service.node.store.nodesLogPath(campaignId), idemPath(service, campaignId)].map(file => readFileSync(file));
    const before = snapshot();
    expect(() => importPack(service, campaignId, pack)).toThrow();
    expect(snapshot()).toEqual(before);
    expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL');
  });

  it('does not rewrite a partially migrated historical store', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const pack = validPack(campaignId);
    const first = importPack(service, campaignId, pack);
    const portableRef = String(first.pack_artifact_ref);
    const artifactFile = artifactPathFromRef(service, portableRef);
    const legacyRef = pathToFileURL(join('/Users/old-machine/moved-project/idea-store/campaigns', campaignId, 'artifacts/generation', basename(artifactFile))).href;
    const nodeId = String((first.imported as Array<Record<string, unknown>>)[0]!.node_id);

    const currentArchive = JSON.parse(readFileSync(artifactFile, 'utf8')) as Record<string, unknown>;
    const legacyArchive = structuredClone(currentArchive) as Record<string, unknown>;
    const legacyAssembled = (legacyArchive.engine_assembled as Record<string, unknown>).nodes as Record<string, Record<string, unknown>>;
    const legacyArchiveInputs = (legacyAssembled[nodeId]!.operator_trace as Record<string, unknown>).inputs as Record<string, unknown>;
    legacyArchiveInputs.pack_artifact = legacyRef;
    const legacyArchiveHash = payloadHash(legacyArchive);
    // Disk remains on the already-migrated archive, as if the previous run died
    // after archive rewrite but before idempotency was updated.

    const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
    const nodeInputs = (nodes[nodeId]!.operator_trace as Record<string, unknown>).inputs as Record<string, unknown>;
    nodeInputs.pack_artifact = legacyRef;
    service.node.store.saveNodes(campaignId, nodes);
    const logPath = service.node.store.nodesLogPath(campaignId);
    writeFileSync(logPath, readFileSync(logPath, 'utf8').replaceAll(portableRef, legacyRef), 'utf8');

    const idem = loadIdem(service, campaignId);
    const record = idem['node.import_generated:import-key-1']!;
    record.response.payload.pack_artifact_ref = legacyRef;
    record.response.payload.archive_hash = legacyArchiveHash;
    (record.response.payload.idempotency as Record<string, unknown>).is_replay = false;
    writeFileSync(idemPath(service, campaignId), `${JSON.stringify(idem, null, 2)}\n`, 'utf8');

    const snapshot = () => [artifactFile, service.node.store.nodesLatestPath(campaignId),
      service.node.store.nodesLogPath(campaignId), idemPath(service, campaignId)].map(file => readFileSync(file));
    const before = snapshot();
    expect(() => importPack(service, campaignId, pack)).toThrow();
    expect(snapshot()).toEqual(before);
  });

  it('rejects a pack whose campaign_id disagrees with the param', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const pack = validPack(campaignId, { campaign_id: 'zzzzzzzz' });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'pack_campaign_mismatch');
  });

  it('rejects unknown operator families, including Seed', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    for (const family of ['IslandEvolution', 'Seed']) {
      const pack = mutateCandidate(validPack(campaignId), candidate => {
        (candidate.provenance as Record<string, unknown>).operator_family = family;
      });
      expectRpcError(() => importPack(service, campaignId, pack), -32002, 'operator_family_unknown');
    }
  });

  it('rejects committed-but-not-enabled families like reserved triggers', () => {
    // Mutation is enabled now (parent-bearing derived import); Recombination
    // and AnalogyTransfer stay committed vocabulary awaiting their evidence
    // disciplines (bridge claims / per-edge source verification).
    const service = freshService();
    const campaignId = initCampaign(service);
    for (const [family, operatorId] of [
      ['Recombination', 'recombine.method_transfer.v1'],
      ['AnalogyTransfer', 'analogy.structure_transfer.v1'],
    ] as const) {
      const pack = mutateCandidate(validPack(campaignId), candidate => {
        const provenance = candidate.provenance as Record<string, unknown>;
        provenance.operator_family = family;
        provenance.operator_id = operatorId;
      });
      const error = expectRpcError(() => importPack(service, campaignId, pack), -32002, 'operator_family_not_enabled');
      expect((error.data.details as Record<string, unknown>).enabled).toEqual(['LiteratureMining', 'FailureRouting', 'Mutation']);
    }
  });

  it('enforces arity, parent existence, and honest parent revisions', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const seedNodeId = Object.keys(service.node.store.loadNodes(campaignId))[0]!;
    const failureTrigger = { artifact_ref: 'file:///tmp/failed.jsonl', kind: 'failure_recorded' };
    const asFailureRouting = (candidate: Record<string, unknown>, parents: string[]) => {
      const provenance = candidate.provenance as Record<string, unknown>;
      provenance.operator_family = 'FailureRouting';
      provenance.operator_id = 'failroute.avoid_dead_end.v1';
      provenance.parent_node_ids = parents;
    };

    // LiteratureMining requires exactly zero parents
    let pack = mutateCandidate(validPack(campaignId, {
      evidence_snapshot: {
        parent_revisions: { [seedNodeId]: 1 },
        survey_artifact_ref: 'file:///tmp/survey-artifact.json',
        survey_content_hash: `sha256:${'c'.repeat(64)}`,
      },
    }), candidate => {
      (candidate.provenance as Record<string, unknown>).parent_node_ids = [seedNodeId];
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'operator_arity_invalid');

    // duplicate parents are refused before arity counts them twice
    pack = mutateCandidate(validPack(campaignId, { trigger: failureTrigger }), candidate => {
      asFailureRouting(candidate, [seedNodeId, seedNodeId]);
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'operator_arity_invalid');

    // nonexistent parent
    pack = mutateCandidate(validPack(campaignId, { trigger: failureTrigger }), candidate => {
      asFailureRouting(candidate, ['zzzzzzzz']);
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32004, 'node_not_found');

    // real parent but no recorded read-time revision
    pack = mutateCandidate(validPack(campaignId, { trigger: failureTrigger }), candidate => {
      asFailureRouting(candidate, [seedNodeId]);
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'parent_revisions_missing');

    // fabricated FUTURE revision is refused
    pack = mutateCandidate(validPack(campaignId, {
      evidence_snapshot: { parent_revisions: { [seedNodeId]: 7 } },
      trigger: failureTrigger,
    }), candidate => {
      asFailureRouting(candidate, [seedNodeId]);
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'parent_revision_invalid');

    // a parented FailureRouting candidate must reroute an ARCHIVED parent
    pack = mutateCandidate(validPack(campaignId, {
      evidence_snapshot: { parent_revisions: { [seedNodeId]: 1 } },
      trigger: failureTrigger,
    }), candidate => {
      asFailureRouting(candidate, [seedNodeId]);
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'anchor_missing');

    // honest revision + archived parent imports and pins parent lineage
    archiveNode(service, campaignId, seedNodeId);
    pack = mutateCandidate(validPack(campaignId, {
      evidence_snapshot: { parent_revisions: { [seedNodeId]: 1 } },
      trigger: failureTrigger,
    }), candidate => {
      asFailureRouting(candidate, [seedNodeId]);
    });
    const result = importPack(service, campaignId, pack, 'import-failroute-parented');
    const nodeId = String((result.imported as Array<Record<string, unknown>>)[0]!.node_id);
    const node = service.node.store.loadNodes<Record<string, unknown>>(campaignId)[nodeId]!;
    expect(node.parent_node_ids).toEqual([seedNodeId]);
    const inputs = (node.operator_trace as Record<string, unknown>).inputs as Record<string, unknown>;
    expect(inputs.parent_revisions).toEqual({ [seedNodeId]: 1 });
  });

  it('rejects reserved vocabulary triggers and non-manual triggers without an artifact_ref', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    let pack = validPack(campaignId, { trigger: { artifact_ref: 'file:///tmp/match.json', kind: 'match_concluded' } });
    const error = expectRpcError(() => importPack(service, campaignId, pack), -32002, 'trigger_not_enabled');
    expect((error.data.details as Record<string, unknown>).enabled).toEqual(['manual', 'survey_updated', 'failure_recorded']);

    pack = validPack(campaignId, { trigger: { kind: 'survey_updated' } });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'trigger_not_enabled');
  });

  it('enforces retrieval receipts for every evidence URI (no receipt, no URI)', () => {
    const service = freshService();
    const campaignId = initCampaign(service);

    // claim URI missing from evidence_uris_used
    let pack = mutateCandidate(validPack(campaignId), candidate => {
      (candidate.provenance as Record<string, unknown>).evidence_uris_used = [URI_A];
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'evidence_receipt_missing');

    // URI without a receipt
    pack = mutateCandidate(validPack(campaignId), candidate => {
      const inputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      inputs.retrieval_receipts = [{ source: 'literature_survey_v1#papers/refA', uri: URI_A }];
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'evidence_receipt_missing');
  });

  it('bans the seed placeholder evidence URI outright', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const pack = mutateCandidate(validPack(campaignId), candidate => {
      const provenance = candidate.provenance as Record<string, unknown>;
      provenance.evidence_uris_used = [URI_A, URI_B, 'https://example.org/reference'];
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'placeholder_evidence_forbidden');
  });

  it('requires a survey anchor for LiteratureMining and re-anchored references for gaps', () => {
    const service = freshService();
    const campaignId = initCampaign(service);

    let pack = mutateCandidate(validPack(campaignId), candidate => {
      const inputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      delete inputs.anchor;
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'anchor_missing');

    pack = mutateCandidate(validPack(campaignId), candidate => {
      const inputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      inputs.anchor = { kind: 'gap', statement: 'nobody has measured effect X under condition Z' };
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'gap_unanchored');

    pack = mutateCandidate(validPack(campaignId), candidate => {
      const inputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      inputs.anchor = {
        kind: 'gap',
        resolved_refs: ['https://example.com/paper-c'],
        statement: 'nobody has measured effect X under condition Z',
      };
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'gap_unanchored');

    // resolved AND receipted gap imports fine
    pack = mutateCandidate(validPack(campaignId), candidate => {
      const inputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      inputs.anchor = {
        kind: 'gap',
        resolved_refs: [URI_A],
        statement: 'nobody has measured effect X under condition Z',
      };
    });
    const result = importPack(service, campaignId, pack, 'import-gap');
    expect(result.imported_count).toBe(1);
  });

  it('requires pinned failure-ledger references for parentless FailureRouting candidates', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const failureTrigger = { artifact_ref: 'file:///tmp/failed.jsonl', kind: 'failure_recorded' };
    const asFailureRouting = (candidate: Record<string, unknown>) => {
      const provenance = candidate.provenance as Record<string, unknown>;
      provenance.operator_family = 'FailureRouting';
      provenance.operator_id = 'failroute.avoid_dead_end.v1';
    };

    // no refs at all
    let pack = mutateCandidate(validPack(campaignId, { trigger: failureTrigger }), asFailureRouting);
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'anchor_missing');

    // refs present but NOT pinned in evidence_snapshot.failed_approach_refs
    pack = mutateCandidate(validPack(campaignId, { trigger: failureTrigger }), candidate => {
      asFailureRouting(candidate);
      ((candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>)
        .failed_approach_refs = ['file:///tmp/failed.jsonl#entry-3'];
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'anchor_missing');

    // pinned refs import
    pack = mutateCandidate(
      validPack(campaignId, {
        evidence_snapshot: { failed_approach_refs: ['file:///tmp/failed.jsonl#entry-3'] },
        trigger: failureTrigger,
      }),
      candidate => {
        asFailureRouting(candidate);
        ((candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>)
          .failed_approach_refs = ['file:///tmp/failed.jsonl#entry-3'];
      },
    );
    const result = importPack(service, campaignId, pack, 'import-failroute');
    expect(result.imported_count).toBe(1);
  });

  it('declares parameter tweaks and rewordings non-novel', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const pack = mutateCandidate(validPack(campaignId), candidate => {
      (candidate.novelty_delta as Record<string, unknown>).delta_type = 'parameter_tweak';
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'novelty_delta_non_novel');
  });

  it('rejects generator-supplied engine-owned trace keys', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    let pack = mutateCandidate(validPack(campaignId), candidate => {
      const inputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      inputs.trigger = { kind: 'manual' };
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'trace_key_reserved');

    pack = mutateCandidate(validPack(campaignId), candidate => {
      const inputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      inputs.novelty_delta = { spoofed: true };
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'trace_key_reserved');

    pack = mutateCandidate(validPack(campaignId), candidate => {
      const params = (candidate.provenance as Record<string, unknown>).trace_params as Record<string, unknown>;
      params.formalization = { mode: 'spoofed' };
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'trace_key_reserved');

    // The rewrite history is written only by node.rewrite_provenance; a
    // generator pre-seeding it would fabricate correction provenance.
    pack = mutateCandidate(validPack(campaignId), candidate => {
      const inputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      inputs.provenance_rewrites = [{ field: 'novelty_delta.closest_prior', spoofed: true }];
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'trace_key_reserved');
  });

  it('reserves the novelty-delta claim prefix: a generator-supplied twin is rejected', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    // The engine appends exactly one reserved-prefix claim at import; a
    // candidate may not impersonate that engine-assembled identity.
    const pack = mutateCandidate(validPack(campaignId), candidate => {
      const claims = (candidate.card_fields as Record<string, unknown>).claims as Array<Record<string, unknown>>;
      // Re-label an already schema-valid claim so it collides with the reserved
      // prefix (schema shape unchanged; only the text triggers the reservation).
      claims[0]!.claim_text = 'Novelty delta vs closest prior (spoofed): a generator-authored twin of the engine claim';
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'reserved_claim_prefix');
  });

  it('rejects closest_prior values that contain the reserved claim delimiter', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const pack = mutateCandidate(validPack(campaignId), candidate => {
      (candidate.novelty_delta as Record<string, unknown>).closest_prior = 'refA): ambiguous';
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'schema_invalid');
  });

  it('bans the placeholder URI anywhere in the candidate, including gap anchors and receipts', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const pack = mutateCandidate(validPack(campaignId), candidate => {
      const inputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      inputs.anchor = {
        kind: 'gap',
        resolved_refs: ['https://example.org/reference'],
        statement: 'a gap the generator failed to actually re-anchor',
      };
      (inputs.retrieval_receipts as Array<Record<string, unknown>>).push(
        { source: 'self-written-fabricated-receipt', uri: 'https://example.org/reference' },
      );
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'placeholder_evidence_forbidden');
  });

  it('requires receipts for rationale_draft.references and URI-shaped closest_prior', () => {
    const service = freshService();
    const campaignId = initCampaign(service);

    // a bibliography entry with no receipt is a fabricated-decoration vector
    let pack = mutateCandidate(validPack(campaignId), candidate => {
      (candidate.rationale_draft as Record<string, unknown>).references = ['https://example.com/unfetched-decoration'];
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'evidence_receipt_missing');

    // URI-shaped closest_prior must itself be receipted
    pack = mutateCandidate(validPack(campaignId), candidate => {
      (candidate.novelty_delta as Record<string, unknown>).closest_prior = 'https://example.com/never-retrieved';
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'evidence_receipt_missing');

    // a survey ref_key closest_prior needs no receipt; the injected delta claim then carries no URI
    pack = mutateCandidate(validPack(campaignId), candidate => {
      (candidate.novelty_delta as Record<string, unknown>).closest_prior = 'refA';
    });
    const result = importPack(service, campaignId, pack, 'import-refkey-prior');
    const nodeId = String((result.imported as Array<Record<string, unknown>>)[0]!.node_id);
    const card = service.node.store.loadNodes<Record<string, unknown>>(campaignId)[nodeId]!.idea_card as Record<string, unknown>;
    const deltaClaim = (card.claims as Array<Record<string, unknown>>)[2]!;
    expect(deltaClaim.evidence_uris).toEqual([]);
  });

  it('requires a pinned survey snapshot for LiteratureMining and refuses invalid anchor kinds', () => {
    const service = freshService();
    const campaignId = initCampaign(service);

    let pack = validPack(campaignId, {
      evidence_snapshot: {},
      trigger: { kind: 'manual' },
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'evidence_snapshot_missing');

    const ref = `project://survey.json#sha256:${'a'.repeat(64)}`;
    const conflict = validPack(campaignId, {
      evidence_snapshot: { survey_artifact_ref: ref, survey_content_hash: `sha256:${'b'.repeat(64)}` },
    });
    expectRpcError(() => importPack(service, campaignId, conflict), -32002, 'evidence_snapshot_missing');

    pack = mutateCandidate(validPack(campaignId), candidate => {
      const inputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      inputs.anchor = { kind: 'vibe', statement: 'not a recognized anchor kind' };
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'anchor_missing');
  });

  function campaignBytes(service: IdeaEngineRpcService, campaignId: string) {
    const root = service.node.store.campaignDir(campaignId);
    return readdirSync(root, { recursive: true, withFileTypes: true })
      .filter(file => file.isFile()).map(file => {
        const path = join(file.parentPath, file.name);
        return [path, createHash('sha256').update(readFileSync(path)).digest('hex')];
      }).sort();
  }

  it('requires the original candidate and current campaign for every row, without partial writes', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const initial = campaignBytes(service, campaignId);
    const pack = validPack(campaignId, { candidates: [tensionCandidate(), secondTensionCandidate()] });
    expectRpcError(() => service.handle('node.import_generated', {
      campaign_id: campaignId, idempotency_key: 'missing', pack,
    }), -32002, 'schema_invalid');
    bindPack(service, campaignId, pack);
    const rows = pack.candidates as Array<Record<string, unknown>>;
    const first = rows[0]!;
    const second = rows[1]!;
    const original = structuredClone(second);
    (second.card_fields as Record<string, unknown>).required_observables = ['changed'];
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'dedup_candidate_mismatch');
    rows[1] = original;
    [first.dedup, original.dedup] = [original.dedup, first.dedup];
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'dedup_candidate_mismatch');
    expect(campaignBytes(service, campaignId)).toEqual(initial);

    const firstPack = bindPack(service, campaignId, validPack(campaignId));
    const concurrent = bindPack(service, campaignId, validPack(campaignId, { candidates: [secondTensionCandidate()] }));
    const created = importPack(service, campaignId, firstPack);
    const afterFirst = campaignBytes(service, campaignId);
    const later = { ...firstPack, created_at: '2026-07-06T00:00:01Z' };
    expectRpcError(() => importPack(service, campaignId, later, 'repacked'), -32002, 'dedup_snapshot_stale');
    expectRpcError(() => importPack(service, campaignId, concurrent, 'second'), -32002, 'dedup_snapshot_stale');
    expect(campaignBytes(service, campaignId)).toEqual(afterFirst);
    const secondPack = validPack(campaignId, { candidates: [secondTensionCandidate()] });
    expect(importPack(service, campaignId, secondPack, 'second').imported_count).toBe(1);
    const afterSecond = campaignBytes(service, campaignId);
    expect(importPack(service, campaignId, firstPack)).toMatchObject({
      imported: created.imported, idempotency: { is_replay: true },
    });
    expect(campaignBytes(service, campaignId)).toEqual(afterSecond);
  });

  function computePlan(candidate: Record<string, unknown>) {
    return (candidate.card_fields as Record<string, unknown>).minimal_compute_plan as Record<string, unknown>[];
  }

  it('preserves resource estimates without affecting rank, ties or fixed-seed allocation', () => {
    function run(required_infrastructure: string, estimated_compute_hours_log10: number) {
      const rootDir = mkdtempSync(join(tmpdir(), 'idea-resource-'));
      tempDirs.push(rootDir);
      const now = () => '2026-07-07T00:00:00Z';
      const service = new IdeaEngineRpcService({ rootDir, projectRoot: rootDir, createId: makeIdSequence(), now });
      const campaign_id = initCampaign(service);
      const first = tensionCandidate();
      const second = secondTensionCandidate();
      const estimate = { required_infrastructure, estimated_compute_hours_log10 };
      Object.assign(computePlan(first)[0]!, estimate);
      Object.assign(computePlan(second)[0]!, { required_infrastructure: 'workstation', estimated_compute_hours_log10: 2 });
      const result = importPack(service, campaign_id, validPack(campaign_id, { candidates: [first, second] }));
      const ids = (result.imported as Array<{ node_id: string }>).map(row => row.node_id);
      expect(service.handle('node.get', { campaign_id, node_id: ids[0] })).toMatchObject({
        idea_card: { minimal_compute_plan: [estimate] }, posterior: null,
      });
      for (const node_id of ids) {
        service.handle('node.set_lifecycle', {
          campaign_id, node_id, idempotency_key: 'review-' + node_id, lifecycle_state: 'admission_review',
        });
        service.handle('node.set_posterior', {
          campaign_id, node_id, idempotency_key: 'posterior-' + node_id,
          literature_coverage: saturatedCoverage(node_id),
          posterior: {
            assessment_scope: 'scientific_merit',
            reviewed_revision: service.handle('node.get', { campaign_id, node_id }).revision,
            evidence_count: 8, value: 0.7,
          },
        });
      }
      const rank = service.handle('rank.compute', { campaign_id, method: 'posterior', idempotency_key: 'rank' });
      expect(rank.ranked_nodes).toMatchObject(ids.map(node_id => ({ node_id, posterior_value: 0.7, evidence_count: 8 })));
      expect(rank.tie_groups).toMatchObject([{ node_ids: ids, within_group_order_informative: false }]);

      const allocation = fileURLToPath(new URL('../../../skills/idea-allocation/scripts/thompson_allocation.py', import.meta.url));
      const out = join(rootDir, 'allocations');
      execFileSync('python3', [
        '-B', allocation, '--nodes', service.read.store.nodesLatestPath(campaign_id), '--artifact-dir', out,
        '--seed', '7', '--deep-slots', '1', '--recon-slots', '0', '--generated-at', now(),
      ], { timeout: 10_000 });
      const files = readdirSync(out);
      expect(files).toHaveLength(1);
      const decision = JSON.parse(readFileSync(join(out, files[0]!), 'utf8'));
      // The seed is a cold start. The two generated ideas compete for one slot.
      expect(decision.candidates).toMatchObject([
        { allocation: 'deep_investment', sampled_value: expect.any(Number) },
        { allocation: 'hold', sampled_value: expect.any(Number) },
        { allocation: 'reconnaissance', sampled_value: null },
      ]);
      return { rank, decision, packHash: result.pack_hash };
    }

    const small = run('laptop', 0);
    const large = run('cluster', 6);
    expect(large.packHash).not.toBe(small.packHash);
    expect(large.decision.inputs.nodes_sha256).not.toBe(small.decision.inputs.nodes_sha256);
    expect(large.rank).toEqual(small.rank);
    expect(large.decision.candidates).toEqual(small.decision.candidates);
  });

  it('blocks another draw for the same idea with revised estimates while preserving independent methods', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const original = tensionCandidate();
    computePlan(original).push({
      step: 'check the sign', method: 'direct evaluation', estimated_difficulty: 'moderate',
      required_infrastructure: 'laptop', estimated_compute_hours_log10: 0, estimate_confidence: 'high',
    });
    const revision = structuredClone(original);
    const result = importPack(service, campaignId, validPack(campaignId, { candidates: [original] }));
    const before = campaignBytes(service, campaignId);
    const nodeId = (result.imported as Array<{ node_id: string }>)[0]!.node_id;
    Object.assign(revision.dedup as Record<string, unknown>, {
      decision: 'flagged', nearest_neighbor_node_id: nodeId, nearest_similarity: 0.91,
      override_reason: 'Reassess the second step',
    });
    const stale = bindPack(service, campaignId, validPack(campaignId, { candidates: [structuredClone(revision)] }));
    const estimates = {
      required_infrastructure: 'cluster', estimated_compute_hours_log10: 6,
      estimated_difficulty: 'challenging', estimate_confidence: 'low',
    };
    Object.assign(computePlan((stale.candidates as Record<string, unknown>[])[0]!)[1]!, estimates);
    expectRpcError(() => importPack(service, campaignId, stale, 'stale'), -32002, 'dedup_candidate_mismatch');

    Object.assign(computePlan(revision)[1]!, estimates);
    const copy = validPack(campaignId, { candidates: [structuredClone(revision)] });
    const error = expectRpcError(() => importPack(service, campaignId, copy, 'copy'), -32002, 'cross_pack_duplicate');
    expect(error.data.details).toMatchObject({ duplicate_of: nodeId });
    expect(campaignBytes(service, campaignId)).toEqual(before);

    computePlan(revision)[1]!.method = 'independent limiting argument';
    const distinct = validPack(campaignId, { candidates: [revision] });
    expect(importPack(service, campaignId, distinct, 'distinct').imported_count).toBe(1);
  });

  it('blocks exact cards even with a fresh report but retains a human reason for a distinct near match', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const result = importPack(service, campaignId, validPack(campaignId));
    const nodeId = String((result.imported as Array<Record<string, unknown>>)[0]!.node_id);
    archiveNode(service, campaignId, nodeId);
    const initial = campaignBytes(service, campaignId);
    const same = tensionCandidate();
    (same.provenance as Record<string, unknown>).operator_id = 'different.operator';
    const mixed = validPack(campaignId, { candidates: [secondTensionCandidate(), same] });
    const error = expectRpcError(() => importPack(service, campaignId, mixed, 'mixed'), -32002, 'cross_pack_duplicate');
    expect(error.data.details).toMatchObject({ duplicate_of: nodeId, index: 1 });

    const flagged = tensionCandidate();
    const reason = 'The opposite observable distinguishes two mechanisms with a common anchor.';
    Object.assign(flagged.dedup as Record<string, unknown>, {
      decision: 'flagged', nearest_neighbor_node_id: nodeId, nearest_similarity: 0.91, override_reason: reason,
    });
    const flaggedPack = validPack(campaignId, { candidates: [flagged] });
    expectRpcError(() => importPack(service, campaignId, flaggedPack, 'same'), -32002, 'cross_pack_duplicate');
    const distinct = structuredClone(flagged);
    (distinct.card_fields as Record<string, unknown>).required_observables = ['opposite response'];
    (distinct.dedup as Record<string, unknown>).override_reason = '   ';
    const distinctPack = validPack(campaignId, { candidates: [distinct] });
    bindPack(service, campaignId, distinctPack);
    const { dedup, ...content } = distinct;
    Object.assign(dedup as Record<string, unknown>, { candidate_hash: payloadHash(content) });
    expectRpcError(() => importPack(service, campaignId, distinctPack, 'near'), -32002, 'schema_invalid');
    expect(campaignBytes(service, campaignId)).toEqual(initial);
    (distinct.dedup as Record<string, unknown>).override_reason = reason;
    const accepted = importPack(service, campaignId, distinctPack, 'near');
    const id = String((accepted.imported as Array<Record<string, unknown>>)[0]!.node_id);
    expect(service.node.store.loadNodes(campaignId)[id]).toMatchObject({
      operator_trace: { inputs: { dedup: { decision: 'flagged', override_reason: reason } } },
    });
  });

  it('compares assembled cards even when the split between title and rationale changes', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const first = tensionCandidate();
    const second = tensionCandidate();
    Object.assign(first.rationale_draft as object, { title: 'Check', rationale: 'Shift: R' });
    Object.assign(second.rationale_draft as object, { title: 'Check: Shift', rationale: 'R' });
    const pack = validPack(campaignId, { candidates: [first, second] });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'intra_pack_duplicate');
  });

  it('preserves distinct predictions from a reviewed pair with the same rationale', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const first = tensionCandidate();
    const second = tensionCandidate();
    (second.card_fields as Record<string, unknown>).testable_hypotheses = ['Opposite response under the same conditions'];
    second.dedup = { decision: 'flagged', method: 'charngram-cosine-v1', nearest_similarity: 0.99,
      intra_burst_neighbor_index: 0, override_reason: 'Distinct predictions for the same observation' };
    const pack = validPack(campaignId, { candidates: [first, second] });
    expect(importPack(service, campaignId, pack).imported_count).toBe(2);
  });

  it.each(['closest_prior', 'overlap_summary', 'falsifiable_delta_statement'])(
    'rejects a blank novelty field %s', field => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = mutateCandidate(validPack(campaignId), c => {
        (c.novelty_delta as Record<string, unknown>)[field] = '   ';
      });
      expectRpcError(() => importPack(service, campaignId, pack), -32002, 'schema_invalid');
    },
  );

  it('refuses intra-pack duplicates and self-contradictory dedup records', () => {
    const service = freshService();
    const campaignId = initCampaign(service);

    const twins = validPack(campaignId, { candidates: [tensionCandidate(), tensionCandidate()] });
    const error = expectRpcError(() => importPack(service, campaignId, twins), -32002, 'intra_pack_duplicate');
    expect((error.data.details as Record<string, unknown>).duplicate_of).toBe(0);

    const contradictory = mutateCandidate(validPack(campaignId), candidate => {
      candidate.dedup = { decision: 'unique', method: 'charngram-cosine-v1', nearest_similarity: 0.99 };
    });
    expectRpcError(() => importPack(service, campaignId, contradictory), -32002, 'dedup_inconsistent');
  });

  it('verifies prompt snapshots: declared hashes must be backed by matching archived content', () => {
    const service = freshService();
    const campaignId = initCampaign(service);

    // declared hash with no snapshots at all
    let pack = validPack(campaignId, {});
    delete (pack as Record<string, unknown>).prompt_snapshots;
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'prompt_snapshot_missing');

    // snapshot entry whose content does not hash to its declared hash
    pack = validPack(campaignId, {
      prompt_snapshots: [{ content: 'different content entirely', hash: PROMPT_SNAPSHOT_HASH }],
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'prompt_snapshot_missing');

    // prompt provenance is MANDATORY: a candidate without a declared hash is refused
    pack = mutateCandidate(validPack(campaignId), candidate => {
      delete (candidate.provenance as Record<string, unknown>).prompt_snapshot_hash;
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'prompt_snapshot_missing');

    // origin.prompt_hash hashes the same rendered prompt and must agree
    pack = mutateCandidate(validPack(campaignId), candidate => {
      ((candidate.provenance as Record<string, unknown>).origin as Record<string, unknown>)
        .prompt_hash = `sha256:${'d'.repeat(64)}`;
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'prompt_snapshot_missing');
  });

  it('refuses imports while the campaign is paused', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    service.handle('campaign.pause', { campaign_id: campaignId, idempotency_key: 'pause-1' });
    expectRpcError(() => importPack(service, campaignId, validPack(campaignId)), -32015, 'campaign_not_active');
  });

  it('never overwrites a previously archived pack when the id generator collides', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const first = importPack(service, campaignId, validPack(campaignId));
    const firstArtifact = artifactPathFromRef(service, String(first.pack_artifact_ref));
    const firstBytes = readFileSync(firstArtifact);

    // force the deterministic id sequence to restart, so the second import
    // draws exactly the ids the first import used
    const collidingService = new IdeaEngineRpcService({
      createId: makeIdSequence(),
      rootDir: service.node.store.rootDir,
    });
    const second = collidingService.handle('node.import_generated', {
      campaign_id: campaignId,
      idempotency_key: 'import-collide',
      pack: bindPack(collidingService, campaignId, validPack(campaignId, { candidates: [secondTensionCandidate()] })),
    });
    expect(second.pack_artifact_ref).not.toBe(first.pack_artifact_ref);
    expect(readFileSync(firstArtifact)).toEqual(firstBytes);
  });

  it('surfaces a held mutation lock as store_locked and reclaims stale locks from dead holders', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const lockPath = join(service.node.store.campaignDir(campaignId), '.lock.lck');

    // stale lock from a provably dead process: reclaimed, import succeeds
    writeFileSync(lockPath, JSON.stringify({ created_at: '2026-07-06T00:00:00Z', pid: 999999999 }), 'utf8');
    const result = importPack(service, campaignId, validPack(campaignId));
    expect(result.imported_count).toBe(1);

    // lock held by a live process (ourselves): distinct store_locked error
    writeFileSync(lockPath, JSON.stringify({ created_at: new Date().toISOString(), pid: process.pid }), 'utf8');
    const error = expectRpcError(
      () => importPack(service, campaignId, validPack(campaignId, { candidates: [secondTensionCandidate()] }), 'import-locked'),
      -32603,
      'store_locked',
    );
    expect((error.data.details as Record<string, unknown>).holder_pid).toBe(process.pid);
    rmSync(lockPath, { force: true });

    // zero-byte lock (crash between create and pid write): fresh -> still
    // locked (a live acquirer passes through that window); old -> reclaimed
    writeFileSync(lockPath, '', 'utf8');
    expectRpcError(
      () => importPack(service, campaignId, validPack(campaignId, { candidates: [secondTensionCandidate()] }), 'import-locked-2'),
      -32603,
      'store_locked',
    );
    const past = new Date(Date.now() - 60_000);
    utimesSync(lockPath, past, past);
    const recovered = importPack(service, campaignId, validPack(campaignId, { candidates: [secondTensionCandidate()] }), 'import-after-empty-lock');
    expect(recovered.imported_count).toBe(1);
  });

  it('rejects flagged dedup without an explicit override at the schema layer', () => {
    const service = freshService();
    const campaignId = initCampaign(service);
    const pack = mutateCandidate(validPack(campaignId), candidate => {
      candidate.dedup = { decision: 'flagged', method: 'charngram-cosine-v1' };
    });
    expectRpcError(() => importPack(service, campaignId, pack), -32002, 'schema_invalid');
  });

  it('enforces the nodes budget batch-atomically and flips the campaign to exhausted at the cap', () => {
    const service = freshService();
    const campaignId = initCampaign(service, { max_nodes: 2 });

    // batch of 2 would exceed max_nodes=2 (1 seed already present)
    const twoCandidates = validPack(campaignId, { candidates: [tensionCandidate(), secondTensionCandidate()] });
    const error = expectRpcError(() => importPack(service, campaignId, twoCandidates), -32001, 'dimension_exhausted');
    expect((error.data.details as Record<string, unknown>).exhausted_dimensions).toEqual(['nodes']);
    expect(Object.keys(service.node.store.loadNodes(campaignId))).toHaveLength(1);

    // batch of 1 fits exactly and exhausts the campaign
    const result = importPack(service, campaignId, validPack(campaignId), 'import-fit');
    expect(result.imported_count).toBe(1);
    const status = service.handle('campaign.status', { campaign_id: campaignId });
    expect(status.status).toBe('exhausted');

    // further imports are refused by the campaign state gate
    expectRpcError(() => importPack(service, campaignId, validPack(campaignId), 'import-over'), -32001, 'dimension_exhausted');
  });

  describe('crash recovery (prepared-record drills)', () => {
    function importedNodeId(result: Record<string, unknown>): string {
      return String((result.imported as Array<Record<string, unknown>>)[0]!.node_id);
    }

    it('re-executes freshly when nothing landed (prepared record only)', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);

      // wind the store back to the crash point: prepared record, zero effects
      unlinkSync(artifactPathFromRef(service, String(result.pack_artifact_ref)));
      removeNodeFromStore(service, campaignId, nodeId);
      stripCreateLogLines(service, campaignId, nodeId);
      setNodesUsed(service, campaignId, 1);
      reopenPrepared(service, campaignId, 'import-key-1');

      const retry = importPack(service, campaignId, pack);
      expect((retry.idempotency as Record<string, unknown>).is_replay).toBe(false);
      const retryNodeId = importedNodeId(retry);
      expect(retryNodeId).not.toBe(nodeId); // fresh execution is allowed to re-mint: nothing had landed
      const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
      expect(nodes[retryNodeId]).toBeDefined();
      expect(nodes[nodeId]).toBeUndefined();
      expect(Object.keys(nodes)).toHaveLength(2);
    });

    it('refuses to publish an archive after campaign completion', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const nodeId = importedNodeId(importPack(service, campaignId, pack));
      removeNodeFromStore(service, campaignId, nodeId);
      stripCreateLogLines(service, campaignId, nodeId);
      setNodesUsed(service, campaignId, 1);
      reopenPrepared(service, campaignId, 'import-key-1');
      service.handle('campaign.complete', { campaign_id: campaignId, idempotency_key: 'done' });
      expect(() => importPack(service, campaignId, pack)).toThrow();
      expect(service.node.store.loadNodes(campaignId)[nodeId]).toBeUndefined();
      expect(service.node.store.loadCampaign(campaignId)).toMatchObject({ status: 'completed', usage: { nodes_used: 1 } });
    });

    it('completes a partially landed import from the archived pack without re-minting', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);

      // crash after the pack artifact write: nodes/log/usage missing
      removeNodeFromStore(service, campaignId, nodeId);
      stripCreateLogLines(service, campaignId, nodeId);
      setNodesUsed(service, campaignId, 1);
      reopenPrepared(service, campaignId, 'import-key-1');

      const retry = importPack(service, campaignId, pack);
      expect((retry.idempotency as Record<string, unknown>).is_replay).toBe(true);
      expect(importedNodeId(retry)).toBe(nodeId); // completion, not re-mint
      const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
      expect(nodes[nodeId]).toBeDefined();
      expect(Object.keys(nodes)).toHaveLength(2);
      const logLines = readFileSync(service.node.store.nodesLogPath(campaignId), 'utf8')
        .split('\n').filter(line => line.trim().length > 0)
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(line => line.mutation === 'create' && line.node_id === nodeId);
      expect(logLines).toHaveLength(1);
      const campaign = service.node.store.loadCampaign<Record<string, unknown>>(campaignId)!;
      expect((campaign.usage as Record<string, number>).nodes_used).toBe(2);
    });

    it('does not publish a prepared archive after a competing pack changed the dedup snapshot', () => {
      const service = freshService();
      const campaignId = initCampaign(service, { max_nodes: 2 });
      const pack = validPack(campaignId);
      const store = service.node.store;
      const saveNodes = store.saveNodes;
      store.saveNodes = () => { throw new Error('interrupted before publishing nodes'); };
      try {
        expect(() => importPack(service, campaignId, pack)).toThrow();
      } finally {
        store.saveNodes = saveNodes;
      }
      expect(loadIdem(service, campaignId)['node.import_generated:import-key-1']!.state).toBe('prepared');
      const competing = validPack(campaignId, { created_at: '2026-07-06T00:00:02Z' });
      const published = importPack(service, campaignId, competing, 'other');
      const before = campaignBytes(service, campaignId);
      const error = expectRpcError(() => importPack(service, campaignId, pack), -32603, 'import_recovery_conflict');
      expect(error.data.details).toMatchObject({ message: expect.stringContaining('campaign nodes changed') });
      expect(campaignBytes(service, campaignId)).toEqual(before);
      expect(Object.keys(store.loadNodes(campaignId))).toHaveLength(2);
      expect(store.loadNodes(campaignId)[importedNodeId(published)]).toBeDefined();
    });

    it('never publishes a prepared historical file:// pack after a move', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);
      const portableRef = String(result.pack_artifact_ref);
      const artifactFile = artifactPathFromRef(service, portableRef);
      const legacyRef = pathToFileURL(join('/Users/old-machine/moved-project/idea-store/campaigns', campaignId, 'artifacts/generation', basename(artifactFile))).href;

      const archive = JSON.parse(readFileSync(artifactFile, 'utf8')) as Record<string, unknown>;
      const assembled = (archive.engine_assembled as Record<string, unknown>).nodes as Record<string, Record<string, unknown>>;
      const archivedInputs = (assembled[nodeId]!.operator_trace as Record<string, unknown>).inputs as Record<string, unknown>;
      archivedInputs.pack_artifact = legacyRef;
      const legacyArchiveHash = payloadHash(archive);
      writeFileSync(artifactFile, JSON.stringify(archive, null, 2), 'utf8');

      // Crash after the legacy archive write, then the project moved: the
      // prepared record still names the old absolute file:// path, while the
      // current copy is only discoverable by pack_hash/archive_hash.
      removeNodeFromStore(service, campaignId, nodeId);
      stripCreateLogLines(service, campaignId, nodeId);
      setNodesUsed(service, campaignId, 1);
      const idem = loadIdem(service, campaignId);
      const record = idem['node.import_generated:import-key-1']!;
      record.state = 'prepared';
      record.response.payload.pack_artifact_ref = legacyRef;
      record.response.payload.archive_hash = legacyArchiveHash;
      (record.response.payload.idempotency as Record<string, unknown>).is_replay = false;
      writeFileSync(idemPath(service, campaignId), `${JSON.stringify(idem, null, 2)}\n`, 'utf8');

      const snapshot = () => [artifactFile, service.node.store.nodesLatestPath(campaignId),
        service.node.store.nodesLogPath(campaignId), idemPath(service, campaignId)].map(file => readFileSync(file));
      const before = snapshot();
      expect(() => importPack(service, campaignId, pack)).toThrow();
      expect(snapshot()).toEqual(before);
    });

    it('completes missing log entries and usage when only the node landed', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);

      stripCreateLogLines(service, campaignId, nodeId);
      setNodesUsed(service, campaignId, 1);
      reopenPrepared(service, campaignId, 'import-key-1');

      const retry = importPack(service, campaignId, pack);
      expect((retry.idempotency as Record<string, unknown>).is_replay).toBe(true);
      expect(importedNodeId(retry)).toBe(nodeId);
      const logLines = readFileSync(service.node.store.nodesLogPath(campaignId), 'utf8')
        .split('\n').filter(line => line.trim().length > 0)
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(line => line.mutation === 'create' && line.node_id === nodeId);
      expect(logLines).toHaveLength(1);
      const campaign = service.node.store.loadCampaign<Record<string, unknown>>(campaignId)!;
      expect((campaign.usage as Record<string, number>).nodes_used).toBe(2);
    });

    it('tolerates legitimate post-import mutations during recovery (immutable projection only)', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);

      // evaluation moved the node between crash and retry: review declared,
      // posterior written
      service.handle('node.set_lifecycle', {
        campaign_id: campaignId,
        idempotency_key: 'review-mid-crash',
        lifecycle_state: 'admission_review',
        node_id: nodeId,
      });
      service.handle('node.set_posterior', {
        campaign_id: campaignId,
        idempotency_key: 'posterior-mid-crash',
        literature_coverage: saturatedCoverage(nodeId),
        node_id: nodeId,
        posterior: {
          assessment_scope: 'scientific_merit',
          reviewed_revision: service.handle('node.get', { campaign_id: campaignId, node_id: nodeId }).revision,
          evidence_count: 1, value: 0.4,
        },
      });
      stripCreateLogLines(service, campaignId, nodeId);
      reopenPrepared(service, campaignId, 'import-key-1');

      const retry = importPack(service, campaignId, pack);
      expect((retry.idempotency as Record<string, unknown>).is_replay).toBe(true);
      const node = service.node.store.loadNodes<Record<string, unknown>>(campaignId)[nodeId]!;
      expect((node.posterior as Record<string, unknown>).value).toBe(0.4); // recovery must not clobber evaluation
    });

    it('tolerates a sanctioned closest-prior rewrite during import recovery', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);

      service.handle('node.rewrite_provenance', {
        campaign_id: campaignId,
        field: 'novelty_delta.closest_prior',
        idempotency_key: 'rewrite-mid-import-recovery',
        new_value: URI_B,
        node_id: nodeId,
        reason: 'the retrieved comparison identifies paper B as the actual closest prior',
      });
      reopenPrepared(service, campaignId, 'import-key-1');

      const retry = importPack(service, campaignId, pack);
      expect((retry.idempotency as Record<string, unknown>).is_replay).toBe(true);
      const node = service.node.store.loadNodes<Record<string, unknown>>(campaignId)[nodeId]!;
      const inputs = (node.operator_trace as Record<string, unknown>).inputs as Record<string, unknown>;
      expect((inputs.novelty_delta as Record<string, unknown>).closest_prior).toBe(URI_B);
      expect(inputs.provenance_rewrites).toHaveLength(1);
    });

    it('refuses import recovery when a fabricated rewrite chain has no idempotency witness', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);
      const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
      const inputs = (nodes[nodeId]!.operator_trace as Record<string, unknown>).inputs as Record<string, unknown>;
      (inputs.novelty_delta as Record<string, unknown>).closest_prior = URI_B;
      inputs.provenance_rewrites = [{
        field: 'novelty_delta.closest_prior',
        previous_value: URI_A,
        new_value: URI_B,
        reason: 'fabricated history without a corresponding engine operation',
        rewritten_at: '2026-07-06T01:00:00Z',
        idempotency_key: 'fabricated-rewrite',
      }];
      service.node.store.saveNodes(campaignId, nodes);
      reopenPrepared(service, campaignId, 'import-key-1');

      const error = expectRpcError(
        () => importPack(service, campaignId, pack),
        -32603,
        'import_recovery_conflict',
      );
      expect(String((error.data.details as Record<string, unknown>).message)).toContain('rewrite chain');
    });

    it('refuses an engine-impossible empty provenance rewrite history during import recovery', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);
      const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
      const inputs = (nodes[nodeId]!.operator_trace as Record<string, unknown>).inputs as Record<string, unknown>;
      inputs.provenance_rewrites = [];
      service.node.store.saveNodes(campaignId, nodes);
      reopenPrepared(service, campaignId, 'import-key-1');

      expectRpcError(
        () => importPack(service, campaignId, pack),
        -32603,
        'import_recovery_conflict',
      );
    });

    it('refuses recovery when a stored node disagrees on immutable fields', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);

      const nodes = service.node.store.loadNodes<Record<string, unknown>>(campaignId);
      nodes[nodeId]!.operator_id = 'tampered.v1';
      service.node.store.saveNodes(campaignId, nodes);
      reopenPrepared(service, campaignId, 'import-key-1');

      const error = expectRpcError(
        () => importPack(service, campaignId, pack),
        -32603,
        'import_recovery_conflict',
      );
      expect(String((error.data.details as Record<string, unknown>).message)).toContain('immutable');
    });

    it('refuses recovery when the pack artifact vanished but nodes landed', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);

      unlinkSync(artifactPathFromRef(service, String(result.pack_artifact_ref)));
      reopenPrepared(service, campaignId, 'import-key-1');

      expectRpcError(
        () => importPack(service, campaignId, pack),
        -32603,
        'import_recovery_conflict',
      );
    });

    it('refuses recovery when the archived pack no longer matches the recorded pack_hash', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const artifactFile = artifactPathFromRef(service, String(result.pack_artifact_ref));
      const archive = JSON.parse(readFileSync(artifactFile, 'utf8')) as Record<string, unknown>;
      ((archive.pack as Record<string, unknown>).trigger as Record<string, unknown>).kind = 'manual';
      writeFileSync(artifactFile, JSON.stringify(archive), 'utf8');
      reopenPrepared(service, campaignId, 'import-key-1');

      expectRpcError(
        () => importPack(service, campaignId, pack),
        -32603,
        'import_recovery_conflict',
      );
    });

    it('refuses recovery when the archived assembled node payload was tampered', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);
      const artifactFile = artifactPathFromRef(service, String(result.pack_artifact_ref));
      const archive = JSON.parse(readFileSync(artifactFile, 'utf8')) as Record<string, unknown>;
      const assembled = (archive.engine_assembled as Record<string, unknown>).nodes as Record<string, Record<string, unknown>>;
      assembled[nodeId]!.operator_id = 'tampered.v1'; // pack untouched; only the completion source is corrupted
      writeFileSync(artifactFile, JSON.stringify(archive), 'utf8');
      removeNodeFromStore(service, campaignId, nodeId);
      stripCreateLogLines(service, campaignId, nodeId);
      setNodesUsed(service, campaignId, 1);
      reopenPrepared(service, campaignId, 'import-key-1');

      expectRpcError(
        () => importPack(service, campaignId, pack),
        -32603,
        'import_recovery_conflict',
      );
      // the tampered payload must NOT have been imported
      expect(service.node.store.loadNodes<Record<string, unknown>>(campaignId)[nodeId]).toBeUndefined();
    });

    it('refuses recovery when the archive lacks an assembled node the result recorded', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);
      const artifactFile = artifactPathFromRef(service, String(result.pack_artifact_ref));
      const archive = JSON.parse(readFileSync(artifactFile, 'utf8')) as Record<string, unknown>;
      delete ((archive.engine_assembled as Record<string, unknown>).nodes as Record<string, unknown>)[nodeId];
      writeFileSync(artifactFile, JSON.stringify(archive), 'utf8');
      removeNodeFromStore(service, campaignId, nodeId);
      reopenPrepared(service, campaignId, 'import-key-1');

      expectRpcError(
        () => importPack(service, campaignId, pack),
        -32603,
        'import_recovery_conflict',
      );
    });

    it('completes a multi-candidate import with a partially written log, healing a torn line', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const pack = validPack(campaignId, { candidates: [tensionCandidate(), secondTensionCandidate()] });
      const result = importPack(service, campaignId, pack);
      const ids = (result.imported as Array<Record<string, unknown>>).map(entry => String(entry.node_id));

      // crash mid-append: first create entry landed, second is a torn fragment
      stripCreateLogLines(service, campaignId, ids[1]!);
      const logPath = service.node.store.nodesLogPath(campaignId);
      const torn = readFileSync(logPath, 'utf8') + `{"mutation":"create","node_id":"${ids[1]}`;
      writeFileSync(logPath, torn, 'utf8');
      setNodesUsed(service, campaignId, 1);
      reopenPrepared(service, campaignId, 'import-key-1');

      const retry = importPack(service, campaignId, pack);
      expect((retry.idempotency as Record<string, unknown>).is_replay).toBe(true);
      const lines = readFileSync(logPath, 'utf8').split('\n').filter(line => line.trim().length > 0);
      const parsed: Array<Record<string, unknown>> = [];
      let unparseable = 0;
      for (const line of lines) {
        try {
          parsed.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          unparseable += 1;
        }
      }
      expect(unparseable).toBe(1); // the torn fragment stays behind as its own bad line
      for (const nodeId of ids) {
        expect(parsed.filter(entry => entry.mutation === 'create' && entry.node_id === nodeId)).toHaveLength(1);
      }
      const campaign = service.node.store.loadCampaign<Record<string, unknown>>(campaignId)!;
      expect((campaign.usage as Record<string, number>).nodes_used).toBe(3);
    });

    it('flips a running campaign to exhausted when recovery completion reaches the nodes cap', () => {
      const service = freshService();
      const campaignId = initCampaign(service, { max_nodes: 2 });
      const pack = validPack(campaignId);
      const result = importPack(service, campaignId, pack);
      const nodeId = importedNodeId(result);

      // wind back: node missing, usage under cap, campaign forced back to running
      removeNodeFromStore(service, campaignId, nodeId);
      stripCreateLogLines(service, campaignId, nodeId);
      setNodesUsed(service, campaignId, 1);
      const campaign = service.node.store.loadCampaign<Record<string, unknown> & { campaign_id: string }>(campaignId)!;
      campaign.status = 'running';
      service.node.store.saveCampaign(campaign);
      reopenPrepared(service, campaignId, 'import-key-1');

      const retry = importPack(service, campaignId, pack);
      expect((retry.idempotency as Record<string, unknown>).is_replay).toBe(true);
      const after = service.node.store.loadCampaign<Record<string, unknown>>(campaignId)!;
      expect((after.usage as Record<string, number>).nodes_used).toBe(2);
      expect(after.status).toBe('exhausted');
    });
  });

  describe('Mutation family (parent-bearing derived import)', () => {
    const TRIGGER_URI = 'https://example.com/trigger-review-report';

    function mutationPack(service: IdeaEngineRpcService, campaignId: string): {
      pack: Record<string, unknown>;
      parentId: string;
    } {
      const parentId = Object.keys(service.node.store.loadNodes(campaignId))[0]!;
      const candidate = tensionCandidate();
      const provenance = candidate.provenance as Record<string, unknown>;
      provenance.operator_family = 'Mutation';
      provenance.operator_id = 'mutate.refine.v1';
      provenance.parent_node_ids = [parentId];
      const traceInputs = provenance.trace_inputs as Record<string, unknown>;
      delete traceInputs.anchor;
      traceInputs.trigger_artifact_ref = TRIGGER_URI;
      const parentDelta = 'Restricts the parent proposition to the regime where the trigger result holds, adding the discriminating check.';
      traceInputs.parent_delta_statement = parentDelta;
      (traceInputs.retrieval_receipts as Array<Record<string, unknown>>).push({
        source: 'team/runs/review-cycle#report',
        uri: TRIGGER_URI,
      });
      // The typed delta claim must BE the parent delta (binding by
      // whitespace-collapsed containment).
      const claims = (candidate.card_fields as Record<string, unknown>).claims as Array<Record<string, unknown>>;
      const inference = claims.find(claim => claim.support_type === 'llm_inference')!;
      inference.claim_text = `Delta vs parent: ${parentDelta}`;
      const draft = candidate.rationale_draft as Record<string, unknown>;
      draft.title = 'Refine the parent proposition against the new result';
      draft.rationale = 'The trigger artifact shows the parent proposition fails in one regime; the mutated variant restricts scope and adds the discriminating check.';
      const pack = validPack(campaignId, { candidates: [candidate] });
      (pack.evidence_snapshot as Record<string, unknown>).parent_revisions = { [parentId]: 1 };
      return { pack, parentId };
    }

    it('imports a parented mutation whose delta is typed inference and whose trigger has a receipt', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const { pack, parentId } = mutationPack(service, campaignId);
      const result = importPack(service, campaignId, pack);
      expect(result.imported_count).toBe(1);
      const entry = (result.imported as Array<Record<string, unknown>>)[0]!;
      expect(entry.operator_family).toBe('Mutation');
      const node = service.node.store.loadNodes<Record<string, unknown>>(campaignId)[String(entry.node_id)]!;
      expect(node.parent_node_ids).toEqual([parentId]);
      const trace = node.operator_trace as Record<string, unknown>;
      const inputs = trace.inputs as Record<string, unknown>;
      expect(inputs.trigger_artifact_ref).toBe(TRIGGER_URI);
      expect((inputs.parent_revisions as Record<string, unknown>)[parentId]).toBe(1);
    });

    it('imports a short, explicitly bound change without adding text', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const { pack } = mutationPack(service, campaignId);
      const candidate = (pack.candidates as Array<Record<string, any>>)[0]!;
      candidate.provenance.trace_inputs.parent_delta_statement = '只保留正值';
      candidate.card_fields.claims.find((c: any) => c.support_type === 'llm_inference').claim_text = '改动：只保留正值。';
      candidate.novelty_delta.falsifiable_delta_statement = '负值消失';
      Object.assign(candidate.rationale_draft, { title: '约束', rationale: '只保留正值' });
      const result = importPack(service, campaignId, pack);
      const id = String((result.imported as Array<Record<string, unknown>>)[0]!.node_id);
      expect(service.node.store.loadNodes(campaignId)[id]).toMatchObject({
        idea_card: { thesis_statement: '约束: 只保留正值' },
      });
    });

    it.each([['x>0', 'x>0.5'], ['x', 'x!=0'], ['只保留正值', '只保留负值']])(
      'does not bind %s to a different claim %s', (delta, other) => {
        const service = freshService();
        const campaignId = initCampaign(service);
        const { pack } = mutationPack(service, campaignId);
        const candidate = (pack.candidates as Array<Record<string, any>>)[0]!;
        candidate.provenance.trace_inputs.parent_delta_statement = delta;
        candidate.card_fields.claims.find((c: any) => c.support_type === 'llm_inference').claim_text = other;
        expectRpcError(() => importPack(service, campaignId, pack), -32002, 'delta_claim_missing');
      },
    );

    it('refuses a mutation without the trigger artifact anchor', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const { pack } = mutationPack(service, campaignId);
      const candidate = (pack.candidates as Array<Record<string, unknown>>)[0]!;
      const traceInputs = (candidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      delete traceInputs.trigger_artifact_ref;
      expectRpcError(() => importPack(service, campaignId, pack), -32002, 'anchor_missing');
    });

    it('refuses a whitespace-only trigger anchor and a missing or blank parent-delta statement', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const whitespace = mutationPack(service, campaignId);
      const wsCandidate = (whitespace.pack.candidates as Array<Record<string, unknown>>)[0]!;
      const wsInputs = (wsCandidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      wsInputs.trigger_artifact_ref = '   ';
      expectRpcError(() => importPack(service, campaignId, whitespace.pack, 'import-ws'), -32002, 'anchor_missing');

      const missingDelta = mutationPack(service, campaignId);
      const mdCandidate = (missingDelta.pack.candidates as Array<Record<string, unknown>>)[0]!;
      const mdInputs = (mdCandidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      delete mdInputs.parent_delta_statement;
      const missingError = expectRpcError(
        () => importPack(service, campaignId, missingDelta.pack, 'import-nodelta'),
        -32002,
        'anchor_missing',
      );
      expect(String((missingError.data.details as Record<string, unknown>).message)).toContain('parent_delta_statement');

      const shortDelta = mutationPack(service, campaignId);
      const sdCandidate = (shortDelta.pack.candidates as Array<Record<string, unknown>>)[0]!;
      const sdInputs = (sdCandidate.provenance as Record<string, unknown>).trace_inputs as Record<string, unknown>;
      sdInputs.parent_delta_statement = '      ';
      expectRpcError(() => importPack(service, campaignId, shortDelta.pack, 'import-short'), -32002, 'anchor_missing');
    });

    it('refuses an unbound typed claim: the inference claim must contain the parent-delta statement', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const { pack } = mutationPack(service, campaignId);
      const candidate = (pack.candidates as Array<Record<string, unknown>>)[0]!;
      const claims = (candidate.card_fields as Record<string, unknown>).claims as Array<Record<string, unknown>>;
      const inference = claims.find(claim => claim.support_type === 'llm_inference')!;
      inference.claim_text = 'an unrelated inference claim that never states the parent delta';
      const error = expectRpcError(() => importPack(service, campaignId, pack, 'import-unbound'), -32002, 'delta_claim_missing');
      expect(String((error.data.details as Record<string, unknown>).message)).toContain('contains trace_inputs.parent_delta_statement');
    });

    it('refuses a mutation whose every claim is literature-supported (no typed delta)', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const { pack } = mutationPack(service, campaignId);
      const candidate = (pack.candidates as Array<Record<string, unknown>>)[0]!;
      const claims = (candidate.card_fields as Record<string, unknown>).claims as Array<Record<string, unknown>>;
      const inference = claims.find(claim => claim.support_type === 'llm_inference')!;
      inference.support_type = 'literature';
      inference.evidence_uris = [URI_A];
      const error = expectRpcError(() => importPack(service, campaignId, pack), -32002, 'delta_claim_missing');
      expect(String((error.data.details as Record<string, unknown>).message)).toContain('delta over the parent');
    });

    it('still refuses the not-yet-enabled families', () => {
      const service = freshService();
      const campaignId = initCampaign(service);
      const { pack, parentId } = mutationPack(service, campaignId);
      const candidate = (pack.candidates as Array<Record<string, unknown>>)[0]!;
      const provenance = candidate.provenance as Record<string, unknown>;
      provenance.operator_family = 'Recombination';
      provenance.parent_node_ids = [parentId, parentId];
      const error = expectRpcError(() => importPack(service, campaignId, pack), -32002, 'operator_family_not_enabled');
      expect((error.data.details as Record<string, unknown>).enabled).toEqual([
        'LiteratureMining', 'FailureRouting', 'Mutation',
      ]);
    });
  });
});
