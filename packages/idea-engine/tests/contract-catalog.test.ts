import { describe, expect, it } from 'vitest';
import { ContractRuntimeError, IdeaEngineContractCatalog } from '../src/contracts/catalog.js';

const catalog = new IdeaEngineContractCatalog();

const VALID_PAIRWISE_MATCH = {
  match_id: 'mtch0001',
  campaign_id: 'cmpn0001',
  idea_a_node_id: 'ndae0001',
  idea_b_node_id: 'ndbe0001',
  criteria_commitment: {
    committed_at: '2026-07-05T00:00:00Z',
    criteria: ['mechanism plausibility against cited sources'],
    commitment_hash: `sha256:${'a'.repeat(64)}`,
  },
  panel: [
    {
      // Family labels come from the third-party agent roster (agents.json).
      reviewer_family: 'claude',
      model: 'claude-fable-5',
      vote: 'a',
      anchored_arguments: [
        {
          argument: 'Idea A rests on a published measurement; idea B extrapolates beyond it.',
          anchor_type: 'literature',
          anchor_ref: 'https://example.org/paper-1',
        },
      ],
      unanchored_arguments_discarded: 2,
    },
    {
      reviewer_family: 'gpt',
      model: 'gpt-5.6-terra',
      vote: 'tie',
      anchored_arguments: [],
      unanchored_arguments_discarded: 0,
    },
    {
      reviewer_family: 'glm',
      model: 'glm-5.2',
      vote: 'a',
      anchored_arguments: [],
      unanchored_arguments_discarded: 0,
    },
  ],
  panel_independence: {
    mode: 'cross_family',
    families_present: ['claude', 'glm', 'gpt'],
    families_absent: [
      { family: 'kimi', reason: 'runner exit code 1; runner exit code 1' },
    ],
  },
  outcome: {
    // claude='a', gpt='tie', glm='a' -> votes_a=2, votes_b=0, ties=1
    // winner='a', vote_margin = |2-0|/3 = 2/3, matching validate_pairwise_match's recompute.
    winner: 'a',
    vote_margin: 0.6666666666666666,
    decided_at: '2026-07-05T01:00:00Z',
  },
  observation_write: {
    written: true,
    gaia_package_ref: 'file:///external/project/gaia/pkg-7',
  },
  independent_runners: true,
};

const VALID_ALLOCATION_DECISION = {
  decision_id: 'dcsn0001',
  campaign_id: 'cmpn0001',
  generated_at: '2026-07-05T02:00:00Z',
  method: 'thompson_sampling',
  random_seed: 20260705,
  candidates: [
    {
      node_id: 'ndae0001',
      lifecycle_state: 'admitted',
      posterior_value: 0.62,
      evidence_count: 5,
      sampled_value: 0.71,
      posterior_status: 'current',
      literature_coverage_status: 'saturated',
      allocation_eligible: true,
      exploratory_allocation: false,
      allocation: 'deep_investment',
      budget_note: 'one focused derivation cycle',
    },
    {
      node_id: 'ndbe0001',
      lifecycle_state: 'admitted',
      posterior_value: 0.31,
      evidence_count: 2,
      sampled_value: 0.28,
      posterior_status: 'current',
      literature_coverage_status: 'saturated',
      allocation_eligible: true,
      exploratory_allocation: false,
      allocation: 'hold',
      budget_note: 'no spend this round',
    },
  ],
  waiting_activation: [
    {
      node_id: 'ndwt0001',
      activation_condition: {
        kind: 'data_release',
        description: 'next experimental data release',
        satisfied: false,
      },
      last_checked_at: '2026-07-05T02:00:00Z',
    },
  ],
};

describe('contract catalog: decision-layer schemas', () => {
  it('requires a declared scientific scope and one reviewed revision source for a new score', () => {
    const write = (posterior: unknown) => catalog.validateRequestParams('node.set_posterior', {
      campaign_id: 'cmpn0001', node_id: 'ndae0001', idempotency_key: 'external',
      posterior, literature_coverage: {
        status: 'saturated', survey_ref: 'survey', close_prior_matrix_ref: 'matrix',
      },
    });
    const score = { value: 0.58, evidence_count: 3 };
    const scoped = { ...score, assessment_scope: 'scientific_merit' };
    expect(() => write({ ...score, reviewed_revision: 2 })).toThrow();
    expect(() => write(scoped)).toThrow();
    expect(() => write({ ...scoped, reviewed_revision: 2 })).not.toThrow();
  });

  it('pairs the scientific scores with readings on both sides', () => {
    const passage = { ref: 'record', locator: 'table', quote: 'reference value',
      question: 'What did the closest comparison test?', finding: 'No measurement', challenge: 'Selection bias' };
    const graded = {
      ...VALID_PAIRWISE_MATCH,
      criteria_commitment: { ...VALID_PAIRWISE_MATCH.criteria_commitment, criteria: ['novelty'] },
      panel: VALID_PAIRWISE_MATCH.panel.map(seat => ({
        ...seat, research: { a: passage, b: passage },
        scores: { novelty: {
          a: { score: seat.vote === 'a' ? 2 : 1, reason: 'Adds a measurement' },
          b: { score: 1, reason: 'A measurement is possible' },
        } },
      })),
    };
    const validate = () => catalog.validateAgainstRef('./pairwise_match_v1.schema.json', graded, 'match');
    expect(validate).not.toThrow();
    graded.panel[0].scores.novelty.a.score = 3;
    expect(validate).toThrow();
    Reflect.deleteProperty(graded.panel[0], 'scores');
    expect(validate).toThrow();
  });

  it('accepts a valid pairwise_match_v1 record', () => {
    expect(() => catalog.validateAgainstRef(
      './pairwise_match_v1.schema.json',
      VALID_PAIRWISE_MATCH,
      'test/pairwise_match/valid',
    )).not.toThrow();
  });

  it('accepts a pairwise_match_v1 record with statement_binding and rationale (real assembler output)', () => {
    const sha = `sha256:${'a'.repeat(64)}`;
    const withBinding = structuredClone(VALID_PAIRWISE_MATCH) as Record<string, unknown>;
    withBinding.statement_binding = {
      a: { idea_node_id: VALID_PAIRWISE_MATCH.idea_a_node_id, content_sha256: sha },
      b: { idea_node_id: VALID_PAIRWISE_MATCH.idea_b_node_id, content_sha256: sha },
    };
    withBinding.rationale = 'rematch: a new measurement changed the comparison';
    expect(() => catalog.validateAgainstRef(
      './pairwise_match_v1.schema.json',
      withBinding,
      'test/pairwise_match/with-binding',
    )).not.toThrow();
  });

  it('rejects pairwise_match_v1 records with a malformed commitment hash or empty panel', () => {
    const badHash = structuredClone(VALID_PAIRWISE_MATCH);
    badHash.criteria_commitment.commitment_hash = 'sha256:not-hex';
    expect(() => catalog.validateAgainstRef(
      './pairwise_match_v1.schema.json',
      badHash,
      'test/pairwise_match/bad-hash',
    )).toThrow(ContractRuntimeError);

    const emptyPanel = structuredClone(VALID_PAIRWISE_MATCH);
    emptyPanel.panel = [];
    expect(() => catalog.validateAgainstRef(
      './pairwise_match_v1.schema.json',
      emptyPanel,
      'test/pairwise_match/empty-panel',
    )).toThrow(ContractRuntimeError);

    // Family labels are roster-defined, so an unfamiliar lowercase label such
    // as 'gemini' is schema-valid; what the pattern still rejects is a label
    // that could not be a roster key at all (uppercase, leading digit, ...).
    const badFamily = structuredClone(VALID_PAIRWISE_MATCH);
    (badFamily.panel[0] as Record<string, unknown>).reviewer_family = 'GPT';
    expect(() => catalog.validateAgainstRef(
      './pairwise_match_v1.schema.json',
      badFamily,
      'test/pairwise_match/bad-family',
    )).toThrow(ContractRuntimeError);

    const missingIndependence = structuredClone(VALID_PAIRWISE_MATCH) as Record<string, unknown>;
    delete missingIndependence.panel_independence;
    expect(() => catalog.validateAgainstRef(
      './pairwise_match_v1.schema.json',
      missingIndependence,
      'test/pairwise_match/missing-independence',
    )).toThrow(ContractRuntimeError);

    const badMode = structuredClone(VALID_PAIRWISE_MATCH);
    (badMode.panel_independence as Record<string, unknown>).mode = 'mixed';
    expect(() => catalog.validateAgainstRef(
      './pairwise_match_v1.schema.json',
      badMode,
      'test/pairwise_match/bad-independence-mode',
    )).toThrow(ContractRuntimeError);
  });

  it('accepts a degraded single-family pairwise_match_v1 record with numbered seats', () => {
    const degraded = structuredClone(VALID_PAIRWISE_MATCH) as Record<string, unknown>;
    degraded.panel = [1, 2, 3].map((seat) => ({
      reviewer_family: 'claude',
      seat,
      model: 'claude/host-subagent',
      vote: seat === 2 ? 'tie' : 'a',
      anchored_arguments: [],
      unanchored_arguments_discarded: 0,
    }));
    degraded.panel_independence = {
      mode: 'single_family',
      families_present: ['claude'],
      families_absent: [
        { family: 'gemini', reason: 'declared unavailable in the roster: no local access on this machine' },
      ],
    };
    degraded.independent_runners = false;
    expect(() => catalog.validateAgainstRef(
      './pairwise_match_v1.schema.json',
      degraded,
      'test/pairwise_match/single-family',
    )).not.toThrow();

    // A single-family panel can never claim independent runners; the seats
    // are instances of one host model by definition.
    const dishonest = structuredClone(degraded) as Record<string, unknown>;
    dishonest.independent_runners = true;
    expect(() => catalog.validateAgainstRef(
      './pairwise_match_v1.schema.json',
      dishonest,
      'test/pairwise_match/single-family-dishonest-runners',
    )).toThrow(ContractRuntimeError);
  });

  it('rejects a cross-family panel entry carrying a seat number', () => {
    // panel_independence.mode = cross_family forbids seat on every panel
    // entry (seats only number a degraded single-family panel).
    const seatedCrossFamily = structuredClone(VALID_PAIRWISE_MATCH) as Record<string, unknown>;
    (seatedCrossFamily.panel as Record<string, unknown>[])[0].seat = 1;
    expect(() => catalog.validateAgainstRef(
      './pairwise_match_v1.schema.json',
      seatedCrossFamily,
      'test/pairwise_match/cross-family-with-seat',
    )).toThrow(ContractRuntimeError);
  });

  it('rejects a single-family panel entry missing its seat number', () => {
    // panel_independence.mode = single_family requires seat on every panel
    // entry (the schema conditional mirrors validate_pairwise_match's own
    // enforcement in skills/idea-pairwise-match/scripts/assemble_match.py).
    const unseatedSingleFamily = structuredClone(VALID_PAIRWISE_MATCH) as Record<string, unknown>;
    unseatedSingleFamily.panel = [1, 2, 3].map((seat) => ({
      reviewer_family: 'claude',
      ...(seat === 1 ? {} : { seat }),
      model: 'claude/host-subagent',
      vote: 'a',
      anchored_arguments: [],
      unanchored_arguments_discarded: 0,
    }));
    unseatedSingleFamily.panel_independence = {
      mode: 'single_family',
      families_present: ['claude'],
      families_absent: [],
    };
    unseatedSingleFamily.independent_runners = false;
    expect(() => catalog.validateAgainstRef(
      './pairwise_match_v1.schema.json',
      unseatedSingleFamily,
      'test/pairwise_match/single-family-missing-seat',
    )).toThrow(ContractRuntimeError);
  });

  it('accepts a valid allocation_decision_v1 record', () => {
    expect(() => catalog.validateAgainstRef(
      './allocation_decision_v1.schema.json',
      VALID_ALLOCATION_DECISION,
      'test/allocation_decision/valid',
    )).not.toThrow();
  });

  it('distinguishes historical allocation reads from current investment eligibility', () => {
    const value = { ...structuredClone(VALID_ALLOCATION_DECISION), inputs: {
      algorithm_version: 1, deep_slots: 1, recon_slots: 1, nodes_sha256: 'sha256:' + 'e'.repeat(64),
    } };
    const validate = () => catalog.validateAgainstRef('./allocation_decision_v1.schema.json', value, 'allocation');
    expect(validate).not.toThrow();
    value.candidates[0]!.exploratory_allocation = true;
    expect(validate).toThrow();
    Object.assign(value.candidates[0]!, {
      allocation_eligible: false, posterior_status: 'provisional', lifecycle_state: 'needs_refresh',
      sampled_value: null, literature_coverage_status: 'coverage_incomplete',
    });
    expect(validate).toThrow();
    value.candidates[0]!.allocation = 'reconnaissance';
    expect(validate).not.toThrow();
  });

  it('accepts a cold-start allocation_decision_v1 record with null posterior fields', () => {
    const coldStart = structuredClone(VALID_ALLOCATION_DECISION) as Record<string, unknown>;
    coldStart.candidates = [
      {
        node_id: 'ndae0001',
        lifecycle_state: 'candidate',
        posterior_value: null,
        evidence_count: null,
        sampled_value: null,
        posterior_status: null,
        literature_coverage_status: 'metadata_only',
        allocation_eligible: false,
        exploratory_allocation: false,
        allocation: 'reconnaissance',
        budget_note: 'no posterior yet -- needs belief graph first',
      },
    ];
    (coldStart.waiting_activation as Array<Record<string, unknown>>)[0]!.last_checked_at = null;
    expect(() => catalog.validateAgainstRef(
      './allocation_decision_v1.schema.json',
      coldStart,
      'test/allocation_decision/cold-start',
    )).not.toThrow();
  });

  it('rejects allocation_decision_v1 records with the wrong method or an unknown allocation', () => {
    const badMethod = structuredClone(VALID_ALLOCATION_DECISION);
    (badMethod as Record<string, unknown>).method = 'greedy';
    expect(() => catalog.validateAgainstRef(
      './allocation_decision_v1.schema.json',
      badMethod,
      'test/allocation_decision/bad-method',
    )).toThrow(ContractRuntimeError);

    const badAllocation = structuredClone(VALID_ALLOCATION_DECISION);
    (badAllocation.candidates[0] as Record<string, unknown>).allocation = 'all_in';
    expect(() => catalog.validateAgainstRef(
      './allocation_decision_v1.schema.json',
      badAllocation,
      'test/allocation_decision/bad-allocation',
    )).toThrow(ContractRuntimeError);

    const badCondition = structuredClone(VALID_ALLOCATION_DECISION);
    delete (badCondition.waiting_activation[0]!.activation_condition as Record<string, unknown>).satisfied;
    expect(() => catalog.validateAgainstRef(
      './allocation_decision_v1.schema.json',
      badCondition,
      'test/allocation_decision/bad-condition',
    )).toThrow(ContractRuntimeError);
  });

  it('validates idea_node_v1 with the portfolio fields and rejects the removed eval_info field', () => {
    const node = {
      campaign_id: 'cmpn0001',
      idea_id: 'deaa0001',
      node_id: 'ndce0001',
      revision: 3,
      parent_node_ids: [],
      operator_id: 'seed.import',
      operator_family: 'Seed',
      origin: {
        model: 'seed_pack',
        temperature: 0,
        prompt_hash: `sha256:${'b'.repeat(64)}`,
        timestamp: '2026-07-05T00:00:00Z',
        role: 'SeedImporter',
      },
      operator_trace: {
        inputs: {},
        params: {},
        evidence_uris_used: [],
      },
      rationale_draft: {
        title: 'Portfolio node',
        rationale: 'A candidate idea with an externally computed posterior.',
        risks: ['unverified'],
        kill_criteria: ['fails the first consistency check'],
      },
      idea_card: null,
      lifecycle_state: 'waiting_activation',
      posterior: {
        value: 0.4,
        evidence_count: 2,
        updated_at: '2026-07-05T00:00:00Z',
        gaia_package_ref: 'file:///external/project/gaia/pkg-1',
      },
      literature_coverage: {
        status: 'saturated',
        survey_ref: `project://artifacts/literature/ndce0001-literature_survey_v1.json#sha256:${'c'.repeat(64)}`,
        close_prior_matrix_ref: `project://artifacts/literature/ndce0001-close-prior-matrix.json#sha256:${'d'.repeat(64)}`,
      },
      activation_condition: {
        kind: 'stage_reached',
        description: 'prerequisite derivation milestone complete',
        satisfied: false,
      },
      grounding_audit: null,
      reduction_report: null,
      reduction_audit: null,
      created_at: '2026-07-05T00:00:00Z',
    };
    expect(() => catalog.validateAgainstRef(
      './idea_node_v1.schema.json',
      node,
      'test/idea_node/portfolio-fields',
    )).not.toThrow();

    const withEvalInfo = { ...structuredClone(node), eval_info: { scores: {} } };
    expect(() => catalog.validateAgainstRef(
      './idea_node_v1.schema.json',
      withEvalInfo,
      'test/idea_node/eval-info-removed',
    )).toThrow(ContractRuntimeError);
  });

  it('reports every violation in one message and echoes allowed enum values', () => {
    // A pack with several independent mistakes used to surface one error per resubmit round
    // (fix enum A, resubmit, discover enum B, ...). One validation round must name them all,
    // and enum violations must say which values are allowed.
    const broken = structuredClone(VALID_PAIRWISE_MATCH);
    (broken.panel[0] as Record<string, unknown>).vote = 'strong-a'; // enum violation 1
    (broken.panel[1] as Record<string, unknown>).reviewer_family = 'Gemini'; // label-pattern violation 2
    broken.criteria_commitment.commitment_hash = 'sha256:not-hex'; // pattern violation 3

    let message = '';
    try {
      catalog.validateAgainstRef(
        './pairwise_match_v1.schema.json',
        broken,
        'test/pairwise_match/multi-violation',
      );
    } catch (error) {
      expect(error).toBeInstanceOf(ContractRuntimeError);
      message = (error as Error).message;
    }
    expect(message).toContain('schema_invalid');
    // All three independent violations appear in the single message.
    expect(message).toContain('panel/0/vote');
    expect(message).toContain('panel/1/reviewer_family');
    expect(message).toContain('commitment_hash');
    // Enum violations echo the allowed set so the fix needs no schema spelunking.
    expect(message).toContain('allowed:');
    expect(message).toContain('"tie"');
  });
});
