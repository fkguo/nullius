import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { hepdataFetchMock } = vi.hoisted(() => ({
  hepdataFetchMock: vi.fn(),
}));

vi.mock('../src/api/rateLimiter.js', () => ({
  hepdataFetch: hepdataFetchMock,
}));

import {
  downloadSubmission,
  getRecord,
  getTable,
  searchRecords,
  type HepDataTableData,
} from '../src/api/client.js';

afterEach(() => {
  hepdataFetchMock.mockReset();
});

function searchPage(ids: number[], total: number): Response {
  return new Response(
    JSON.stringify({
      total,
      results: ids.map(id => ({
        id,
        title: `record ${id}`,
        inspire_id: null,
        arxiv_id: null,
        collaborations: [],
        total_tables: 0,
        doi: null,
      })),
    }),
    { status: 200 },
  );
}

describe('HEPData client normalization', () => {
  it('normalizes search inspire_id strings to numeric inspire_recid', async () => {
    hepdataFetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          total: 1,
          results: [
            {
              id: 105881,
              title: 'Precise determination',
              inspire_id: '1857623',
              arxiv_id: 'arXiv:2104.04421',
              collaborations: ['LHCb'],
              total_tables: 1,
              doi: '10.1038/s41567-021-01394-x',
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const result = await searchRecords({ query: 'LHCb', size: 1 });
    expect(result.results[0]?.inspire_recid).toBe(1857623);
    expect(typeof result.results[0]?.inspire_recid).toBe('number');
  });

  it('normalizes record inspire_id strings to numeric inspire_recid', async () => {
    hepdataFetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          recid: 105881,
          record: {
            title: 'Precise determination',
            inspire_id: '1857623',
            arxiv_id: 'arXiv:2104.04421',
            doi: '10.1038/s41567-021-01394-x',
            hepdata_doi: '10.17182/hepdata.105881.v1',
            collaborations: ['LHCb'],
            abstract: '...'
          },
          data_tables: [{ id: 1140582, name: 'Figure 3', doi: null }],
        }),
        { status: 200 },
      ),
    );

    const record = await getRecord(105881);
    expect(record.inspire_recid).toBe(1857623);
    expect(typeof record.inspire_recid).toBe('number');
  });

  it('maps non-numeric inspire_id to null', async () => {
    hepdataFetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          total: 1,
          results: [
            {
              id: 1,
              title: 'Bad record',
              inspire_id: 'not-a-number',
              arxiv_id: null,
              collaborations: [],
              total_tables: 0,
              doi: null,
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const result = await searchRecords({ query: 'bad', size: 1 });
    expect(result.results[0]?.inspire_recid).toBeNull();
  });
});

describe('HEPData getTable formats', () => {
  it('returns parsed object for json', async () => {
    hepdataFetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ name: 'Table 1', description: 'd', doi: null, headers: [], values: [] }),
        { status: 200 },
      ),
    );

    const out = await getTable(42, 'json');
    expect(hepdataFetchMock).toHaveBeenCalledWith('/download/table/42/json');
    expect(typeof out).toBe('object');
    expect((out as HepDataTableData).name).toBe('Table 1');
  });

  it('returns raw text for yaml', async () => {
    hepdataFetchMock.mockResolvedValue(new Response('name: Table\nvalues: []\n', { status: 200 }));

    const out = await getTable(42, 'yaml');
    expect(hepdataFetchMock).toHaveBeenCalledWith('/download/table/42/yaml');
    expect(out).toBe('name: Table\nvalues: []\n');
  });

  it('returns raw text for csv (not JSON-parsed)', async () => {
    hepdataFetchMock.mockResolvedValue(new Response('x,y\n1,2\n', { status: 200 }));

    const out = await getTable(42, 'csv');
    expect(hepdataFetchMock).toHaveBeenCalledWith('/download/table/42/csv');
    expect(out).toBe('x,y\n1,2\n');
    expect(typeof out).toBe('string');
  });
});

describe('HEPData downloadSubmission formats', () => {
  it('defaults to the original submission path', async () => {
    hepdataFetchMock.mockResolvedValue(new Response(new Uint8Array(Buffer.from('UEsDBBQAAAAAABGkjF2rSMLkCQAAAAkAAAAKAAAAaW5wdXQueWFtbGRhdGE6IFtdClBLAQIUAxQAAAAAABGkjF2rSMLkCQAAAAkAAAAKAAAAAAAAAAAAAACAAQAAAABpbnB1dC55YW1sUEsFBgAAAAABAAEAOAAAADEAAAAAAA==', 'base64')), { status: 200 }));

    await downloadSubmission(123);
    expect(hepdataFetchMock).toHaveBeenCalledWith('/download/submission/123/original');
  });

  it('builds the format-specific submission path for each format', async () => {
    for (const format of ['json', 'csv', 'root', 'yaml', 'yoda', 'yoda1', 'yoda.h5'] as const) {
      hepdataFetchMock.mockReset();
      hepdataFetchMock.mockResolvedValue(new Response(format === 'json' ? '[]' : new Uint8Array(gzipSync('data')), { status: 200 }));
      await downloadSubmission(123, format);
      expect(hepdataFetchMock).toHaveBeenCalledWith(`/download/submission/123/${format}`);
    }
  });
});

describe('HEPData searchRecords bounded auto-pagination', () => {
  it('single page when max_results is omitted (effective default = size)', async () => {
    hepdataFetchMock.mockResolvedValue(searchPage([1, 2, 3], 99));

    const result = await searchRecords({ query: 'x', size: 3 });
    expect(hepdataFetchMock).toHaveBeenCalledTimes(1);
    expect(result.total).toBe(99);
    expect(result.results.map(r => r.hepdata_id)).toEqual([1, 2, 3]);
  });

  it('accumulates across pages until max_results is reached', async () => {
    hepdataFetchMock
      .mockResolvedValueOnce(searchPage([1, 2, 3], 99))
      .mockResolvedValueOnce(searchPage([4, 5, 6], 99))
      .mockResolvedValueOnce(searchPage([7, 8, 9], 99));

    const result = await searchRecords({ query: 'x', size: 3, max_results: 7 });
    // 3 pages of 3 = 9 fetched, sliced to 7.
    expect(hepdataFetchMock).toHaveBeenCalledTimes(3);
    expect(result.results.map(r => r.hepdata_id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(result.total).toBe(99);
    // Page numbers increment from the start page.
    expect(hepdataFetchMock.mock.calls[0]?.[0]).toContain('page=1');
    expect(hepdataFetchMock.mock.calls[1]?.[0]).toContain('page=2');
    expect(hepdataFetchMock.mock.calls[2]?.[0]).toContain('page=3');
  });

  it('stops early when a short page signals no more results', async () => {
    hepdataFetchMock
      .mockResolvedValueOnce(searchPage([1, 2, 3], 5))
      .mockResolvedValueOnce(searchPage([4, 5], 5)); // short page -> stop

    const result = await searchRecords({ query: 'x', size: 3, max_results: 50 });
    expect(hepdataFetchMock).toHaveBeenCalledTimes(2);
    expect(result.results.map(r => r.hepdata_id)).toEqual([1, 2, 3, 4, 5]);
  });

  it('does not turn a repeated page or an error envelope into evidence', async () => {
    hepdataFetchMock.mockResolvedValueOnce(searchPage([1], 2)).mockResolvedValueOnce(searchPage([1], 2));
    await expect(searchRecords({ query: 'x', size: 1, max_results: 2 })).rejects.toThrow(/repeated/);
    hepdataFetchMock.mockResolvedValueOnce(Response.json({ error: 'failure' }));
    await expect(searchRecords({ query: 'x' })).rejects.toThrow(/invalid search page/);
    hepdataFetchMock.mockResolvedValueOnce(Response.json({ error: 'failure' }));
    await expect(getTable(12, 'json')).rejects.toThrow(/table/);
  });

  it('stops at an exact page boundary and rejects rows beyond the total', async () => {
    hepdataFetchMock.mockResolvedValueOnce(searchPage([1], 1));
    const result = await searchRecords({ query: 'x', size: 1, max_results: 2 });
    expect(result.results.map(row => row.hepdata_id)).toEqual([1]);
    expect(hepdataFetchMock).toHaveBeenCalledTimes(1);
    hepdataFetchMock.mockResolvedValueOnce(searchPage([2], 1));
    await expect(searchRecords({ query: 'x', size: 1, page: 2 })).rejects.toThrow(/invalid search page/);
  });

  it('clamps max_results to the 200 hard cap (no unbounded crawl)', async () => {
    // Always-full pages of 25 would loop forever without the cap; with the cap
    // the loop performs at most ceil(200/25)=8 fetches and yields exactly 200.
    let id = 0;
    hepdataFetchMock.mockImplementation(() =>
      Promise.resolve(searchPage(Array.from({ length: 25 }, () => ++id), 100000)),
    );

    const result = await searchRecords({ query: 'x', size: 25, max_results: 100000 });
    expect(result.results.length).toBe(200);
    expect(hepdataFetchMock).toHaveBeenCalledTimes(8);
  });
});

describe('HEPData identity checks', () => {
  it('stops competing primary keys before transport, including direct calls', async () => {
    const args = { query: 'Demo', inspire_recid: 42, arxiv_id: '2401.04042', doi: '10.1234/sample' };
    await expect(searchRecords(args)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    const { handleToolCall } = await import('../src/tools/index.js');
    const result = await handleToolCall('hepdata_search', args);
    expect(JSON.parse(result.content[0].text).error.code).toEqual('INVALID_PARAMS');
    expect(hepdataFetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [{ inspire_recid: 42 }, 'ins42'],
    [{ doi: 'https://doi.org/10.1234/Sample' }, '10.1234/Sample'],
    [{ arxiv_id: 'arXiv:2401.04042' }, '2401.04042'],
    [{ arxiv_id: '2401.04042v3' }, '2401.04042v3'],
  ] as const)('admits the verified ID only for %o', async (primary, q) => {
    const rows = [
      { id: 1, inspire_id: '43', arxiv_id: '2401.04043v2', doi: '10.1234/other' },
      { id: 2 },
      { id: 3, inspire_id: '042', arxiv_id: 'arXiv:2401.04042v3', doi: '10.1234/sample' },
    ];
    hepdataFetchMock.mockResolvedValueOnce(Response.json({ total: 15, results: rows }));
    const result = await searchRecords({ ...primary, observables: 'SIG', size: 3 });
    expect(result.results.map(r => r.hepdata_id)).toEqual([3]);
    expect(result.total).toBe(15);
    expect(result.identity_issues).toMatchObject([
      { hepdata_id: 1, reason: 'conflict' },
      { hepdata_id: 2, reason: 'unverified' },
    ]);
    expect(hepdataFetchMock).toHaveBeenCalledOnce();
    const url = new URL(hepdataFetchMock.mock.calls[0][0], 'https://example.invalid');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ q, observables: 'SIG' });
  });

  it('does not assume an unversioned or different revision is the requested one', async () => {
    const results = ['2401.04042', '2401.04042v2'].map((arxiv_id, id) => ({ id: id + 1, arxiv_id }));
    hepdataFetchMock.mockResolvedValueOnce(Response.json({ total: 2, results }));
    const result = await searchRecords({ arxiv_id: '2401.04042v3' });
    expect(result.results).toEqual([]);
    expect(result.identity_issues?.map(issue => issue.reason)).toEqual(['unverified', 'conflict']);
  });

  it.each([{}, { query: 'signal & background' }])('encodes every structured filter with %o', async primary => {
    const filters = {
      collaboration: 'XYZ', observables: 'SIG', reactions: 'E+ E- --> PI+ PI-',
      cmenergies: '0.0,2.0', phrases: 'Form Factor', subject_areas: 'hep-ex',
    };
    hepdataFetchMock.mockResolvedValueOnce(searchPage([7], 1));
    const answer = await searchRecords({ ...primary, ...filters });
    expect(answer.results).toMatchObject([{ hepdata_id: 7 }]);
    const url = new URL(hepdataFetchMock.mock.calls[0][0], 'https://example.invalid');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ...filters, page: '1', size: '10', format: 'json',
      ...('query' in primary ? { q: primary.query } : {}),
    });
  });

  it('refuses a conflicting record on exact retrieval', async () => {
    hepdataFetchMock.mockResolvedValueOnce(Response.json({ recid: 43, record: {} }));
    await expect(getRecord(42)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });
});

describe('HEPData table qualifier mapping', () => {
  const grouped = () => ({
    name: 'Table 1',
    headers: [{ name: 'E', units: 'GeV', colspan: 1 }, { name: 'S', units: 'nb', colspan: 3 }],
    qualifiers: {
      Beam: [{ value: 'proton', colspan: 2 }, { value: 'pion', colspan: 1 }],
      Angle: [{ value: 90, units: 'deg', colspan: 3 }],
    },
    qualifiers_order: ['Angle', 'Beam'],
    values: [[2, 0, 1], [1, 2, 0]].map((order, row) => ({
      x: [{ value: String(row + 1) }],
      y: order.map(group => ({
        group, value: row + 20 + group,
        errors: [
          { label: 'stat', asymerror: { plus: (group + 3) + '%', minus: '-' + (group + 2) + '%' } },
          { label: 'sys', symerror: '2%' },
        ],
      })),
    })),
  });

  it('joins spans to numerical groups independent of row order and matches the native YAML', async () => {
    const source = grouped();
    const yaml = `dependent_variables:
- header: {name: S, units: nb}
  qualifiers: [{name: Beam, value: proton}, {name: Angle, value: 90, units: deg}]
  values: [{value: 20, errors: [{label: stat, asymerror: {plus: '3%', minus: '-2%'}}, {label: sys, symerror: '2%'}]},
           {value: 21, errors: [{label: stat, asymerror: {plus: '3%', minus: '-2%'}}, {label: sys, symerror: '2%'}]}]
- header: {name: S, units: nb}
  qualifiers: [{name: Beam, value: proton}, {name: Angle, value: 90, units: deg}]
  values: [{value: 21, errors: [{label: stat, asymerror: {plus: '4%', minus: '-3%'}}, {label: sys, symerror: '2%'}]},
           {value: 22, errors: [{label: stat, asymerror: {plus: '4%', minus: '-3%'}}, {label: sys, symerror: '2%'}]}]
- header: {name: S, units: nb}
  qualifiers: [{name: Beam, value: pion}, {name: Angle, value: 90, units: deg}]
  values: [{value: 22, errors: [{label: stat, asymerror: {plus: '5%', minus: '-4%'}}, {label: sys, symerror: '2%'}]},
           {value: 23, errors: [{label: stat, asymerror: {plus: '5%', minus: '-4%'}}, {label: sys, symerror: '2%'}]}]
`;
    hepdataFetchMock.mockResolvedValueOnce(Response.json(source)).mockResolvedValueOnce(new Response(yaml));
    const data = await getTable(531, 'json') as HepDataTableData;
    const raw = await getTable(531, 'yaml') as string;
    expect(raw).toBe(yaml);
    const { load } = await import('js-yaml');
    const native = load(raw) as { dependent_variables: {
      header: { name: string; units: string };
      qualifiers: { name: string; value: string | number; units?: string }[];
      values: unknown[];
    }[] };
    expect(data).toMatchObject(source);
    const mapping = data.qualifier_mapping;
    if (mapping.status !== 'mapped') throw Error('Expected group assignment');
    expect(mapping.columns).toHaveLength(3);
    for (const [group, reference] of native.dependent_variables.entries()) {
      const column = mapping.columns[group];
      expect(column.group).toBe(group);
      expect(column.header).toMatchObject(reference.header);
      for (const { name, ...qualifier } of reference.qualifiers) {
        expect(column.qualifiers[name]).toMatchObject(qualifier);
      }
      for (const [index, row] of data.values.entries()) {
        expect(row.y.find(y => y.group === group)).toMatchObject(reference.values[index]);
      }
    }
  });

  it.each([
    ['blank qualifier', (data: ReturnType<typeof grouped>) => { data.qualifiers.Beam[0].value = ' '; }],
    ['conflicting qualifier group', (data: ReturnType<typeof grouped>) => { Object.assign(data.qualifiers.Beam[0], { group: 2 }); }],
    ['short qualifier width', (data: ReturnType<typeof grouped>) => { data.qualifiers.Beam[0].colspan = 1; }],
    ['unbounded width', (data: ReturnType<typeof grouped>) => { data.qualifiers.Angle[0].colspan = 1e12; }],
    ['wrong header', (data: ReturnType<typeof grouped>) => { data.headers[1].colspan = 2; }],
    ['duplicate group', (data: ReturnType<typeof grouped>) => { data.values[1].y[0].group = 2; }],
    ['out-of-range group', (data: ReturnType<typeof grouped>) => { data.values[0].y[1].group = 7; }],
    ['missing cell', (data: ReturnType<typeof grouped>) => { data.values[1].y.pop(); }],
  ] as const)('preserves the original and withholds an interpretation for %s', async (_, change) => {
    const source = grouped();
    change(source);
    hepdataFetchMock.mockResolvedValueOnce(Response.json(source));
    const data = await getTable(531, 'json') as HepDataTableData;
    expect(data).toMatchObject(source);
    expect(data.qualifier_mapping).toMatchObject({ status: 'unresolved', source: { table_id: 531, format: 'yaml' } });
    expect(data.qualifier_mapping).not.toHaveProperty('columns');
  });
});
