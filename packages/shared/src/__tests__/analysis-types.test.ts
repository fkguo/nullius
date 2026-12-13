/**
 * Tests for consolidated analysis-types Zod schemas (NEW-R06).
 *
 * Exercises params and results schemas beyond the enum-only tests in schemas.test.ts.
 */

import { describe, it, expect } from 'vitest';
import * as SharedRoot from '../index.js';
import * as SharedGenerated from '../generated/index.js';
import analysisContract from '../../../../meta/schemas/analysis_types_v1.schema.json' with { type: 'json' };
import {
  AnalyzePapersParamsSchema,
  AnalyzeCollectionParamsSchema,
  FindRelatedParamsSchema,
  ResearchExpansionParamsSchema,
  GenerateSurveyParamsSchema,
  TopicEvolutionParamsSchema,
  TopicEvolutionSchema,
  BatchImportParamsSchema,
  CollectionAnalysisSchema,
  ConnectionsResultSchema,
  RelatedPapersSchema,
  SurveyResultSchema,
  BatchImportResultSchema,
} from '../types/analysis-types.js';

describe('AnalyzePapersParamsSchema', () => {
  it('validates minimal params', () => {
    const result = AnalyzePapersParamsSchema.parse({ recids: ['123'] });
    expect(result.recids).toEqual(['123']);
    expect(result.analysis_type).toEqual(['all']);
  });

  it('rejects empty recids', () => {
    expect(() => AnalyzePapersParamsSchema.parse({ recids: [] })).toThrow();
  });
});

describe('AnalyzeCollectionParamsSchema', () => {
  it('validates with defaults', () => {
    const result = AnalyzeCollectionParamsSchema.parse({ collectionKey: 'ABC' });
    expect(result.collectionKey).toBe('ABC');
    expect(result.max_items).toBe(100);
  });
});

describe('FindRelatedParamsSchema', () => {
  it('validates with strategy', () => {
    const result = FindRelatedParamsSchema.parse({
      recids: ['123'],
      strategy: 'co_citation',
    });
    expect(result.strategy).toBe('co_citation');
    expect(result.limit).toBe(20);
  });

  it('rejects invalid strategy', () => {
    expect(() =>
      FindRelatedParamsSchema.parse({ recids: ['123'], strategy: 'invalid' }),
    ).toThrow();
  });
});

describe('ResearchExpansionParamsSchema', () => {
  it('validates with filters', () => {
    const result = ResearchExpansionParamsSchema.parse({
      seed_recids: ['123'],
      direction: 'forward',
      filters: { min_citations: 10, year_range: { start: 2020 } },
    });
    expect(result.filters?.min_citations).toBe(10);
  });
});

describe('GenerateSurveyParamsSchema', () => {
  it('validates with goal', () => {
    const result = GenerateSurveyParamsSchema.parse({
      seed_recids: ['123'],
      goal: 'comprehensive_review',
    });
    expect(result.prioritize).toBe('relevance');
  });
});

describe('TopicEvolutionParamsSchema', () => {
  it('validates minimal', () => {
    const result = TopicEvolutionParamsSchema.parse({ topic: 'QCD' });
    expect(result.granularity).toBe('5year');
    expect(TopicEvolutionParamsSchema.safeParse({ topic: 'QCD', include_subtopics: false }).success).toBe(false);
  });
});

describe('Analysis-type public ownership', () => {
  it('keeps all actual paper metadata fields in the analysis JSON contract', () => {
    expect(Object.keys(analysisContract.$defs.PaperSummaryRef.properties).sort()).toEqual(Object.keys(SharedRoot.PaperSummarySchema.shape).sort());
  });
  it('keeps runtime topic-evolution authority on the handwritten shared surface', () => {
    expect(SharedRoot.TopicEvolutionParamsSchema).toBe(TopicEvolutionParamsSchema);
    expect(SharedRoot.TopicEvolutionSchema).toBe(TopicEvolutionSchema);
    expect('TopicEvolutionParamsSchema' in SharedGenerated).toBe(false);
    expect('TopicEvolutionSchema' in SharedGenerated).toBe(false);
  });
});

describe('BatchImportParamsSchema', () => {
  it('validates with defaults', () => {
    const result = BatchImportParamsSchema.parse({ recids: ['123'] });
    expect(result.download_pdf).toBe(true);
  });
});

describe('CollectionAnalysisSchema', () => {
  it('validates minimal result', () => {
    const result = CollectionAnalysisSchema.parse({
      item_count: 42,
      date_range: { earliest: '2020-01-01', latest: '2024-12-31' },
    });
    expect(result.item_count).toBe(42);
  });
});

describe('ConnectionsResultSchema', () => {
  it('validates with edges', () => {
    const result = ConnectionsResultSchema.parse({
      internal_edges: [{ source: '1', target: '2' }],
      bridge_papers: [],
      isolated_papers: ['3'],
      complete: true,
      unknown_papers: [],
      reference_lookups: ['1', '2', '3'].map(recid => ({
        recid, status: 'returned', returned_count: recid === '1' ? 1 : 0,
        unresolved_count: 0, truncated_by_limit: false,
      })),
    });
    expect(result.internal_edges).toHaveLength(1);
    expect(result.reference_lookups).toHaveLength(3);
  });

  it('preserves partial reference observations and recovery targets in the runtime and published contract', () => {
    const partial = {
      internal_edges: [], bridge_papers: [], isolated_papers: [],
      complete: false, unknown_papers: ['1', '2'],
      reference_lookups: [
        { recid: '1', status: 'unavailable', returned_count: 0, unresolved_count: 0, truncated_by_limit: false, error: 'offline' },
        { recid: '2', status: 'returned', returned_count: 1, unresolved_count: 0, truncated_by_limit: false, targets: [{ recid: '9', title: 'External' }] },
      ],
    };
    const contract = analysisContract.$defs.ConnectionsResult;
    expect(ConnectionsResultSchema.parse(partial)).toEqual(partial);
    expect(ConnectionsResultSchema.safeParse({ ...partial, complete: undefined }).success).toBe(false);
    expect([...contract.required].sort()).toEqual(Object.keys(partial).sort());
    expect(Object.keys(contract.properties).sort()).toEqual(Object.keys(ConnectionsResultSchema.shape).sort());
    const published = contract.properties.reference_lookups.items;
    const runtime = ConnectionsResultSchema.shape.reference_lookups.element;
    expect(Object.keys(published.properties).sort()).toEqual(Object.keys(runtime.shape).sort());
    expect(published.properties.status.enum).toEqual(runtime.shape.status.options);
    expect([...published.required].sort()).toEqual(Object.keys(runtime.shape).filter(k =>
      !runtime.shape[k as keyof typeof runtime.shape].isOptional()).sort());
  });
});

describe('RelatedPapersSchema', () => {
  it('validates result', () => {
    const result = RelatedPapersSchema.parse({
      papers: [
        {
          recid: '1',
          title: 'Test',
          authors: ['A'],
          relevance_score: 0.9,
          relevance_reason: 'cited',
          connection_count: 5,
        },
      ],
      total_candidates: 100,
    });
    expect(result.papers[0].relevance_score).toBe(0.9);
  });
});

describe('SurveyResultSchema', () => {
  it('validates minimal survey', () => {
    const result = SurveyResultSchema.parse({
      goal: 'comprehensive_review',
      sections: [
        {
          name: 'Intro',
          description: 'Overview',
          papers: [
            {
              recid: '1',
              title: 'P1',
              authors: ['A'],
              why_include: 'foundational',
              priority: 'essential',
              is_review: false,
            },
          ],
        },
      ],
      suggested_reading_order: ['1'],
    });
    expect(result.sections).toHaveLength(1);
  });
});

describe('BatchImportResultSchema', () => {
  it('validates result', () => {
    const result = BatchImportResultSchema.parse({
      total: 3,
      imported: 2,
      skipped: 0,
      failed: 1,
      details: [
        { recid: '1', status: 'imported', zotero_key: 'ZK1' },
        { recid: '2', status: 'imported' },
        { recid: '3', status: 'failed', error: 'timeout' },
      ],
    });
    expect(result.imported).toBe(2);
    expect(result.details[2].error).toBe('timeout');
  });
});
