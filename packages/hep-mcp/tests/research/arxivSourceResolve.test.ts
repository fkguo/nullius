import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/api/client.js', () => ({
  search: vi.fn(),
  getPaper: vi.fn(),
  getByDoi: vi.fn(),
}));

const api = await import('../../src/api/client.js');
const { resolveArxivId, resolveArxivIdRich } = await import('../../src/utils/resolveArxivId.js');

describe('arxivSource.resolveArxivId', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('treats inspire:<recid> identifiers as direct getPaper lookups', async () => {
    vi.mocked(api.getPaper).mockResolvedValueOnce({ recid: '627760', arxiv_id: 'hep-ex/0309032' } as any);
    const arxivId = await resolveArxivId('inspire:627760');
    expect(vi.mocked(api.getPaper)).toHaveBeenCalledWith('627760');
    expect(arxivId).toBe('hep-ex/0309032');
  });

  it('treats numeric identifiers as direct getPaper lookups', async () => {
    vi.mocked(api.getPaper).mockResolvedValueOnce({ recid: '1258603', arxiv_id: '1310.4101' } as any);
    const arxivId = await resolveArxivId('1258603');
    expect(vi.mocked(api.getPaper)).toHaveBeenCalledWith('1258603');
    expect(arxivId).toBe('1310.4101');
  });

  it('treats DOI identifiers as direct getByDoi lookups', async () => {
    vi.mocked(api.getByDoi).mockResolvedValueOnce({ doi: '10.1234/test', arxiv_id: '2401.01234' } as any);
    const arxivId = await resolveArxivId('10.1234/test');
    expect(vi.mocked(api.getByDoi)).toHaveBeenCalledWith('10.1234/test');
    expect(arxivId).toBe('2401.01234');
  });

  it('rich resolve preserves recid even when no arXiv identifier exists', async () => {
    vi.mocked(api.getPaper).mockResolvedValueOnce({ recid: '1821180' } as any);
    const resolved = await resolveArxivIdRich('1821180');
    expect(resolved).toEqual({ arxivId: null, recid: '1821180', doi: undefined });
  });
});

it('keeps a requested revision and never treats a malformed arXiv URL as a search query', async () => {
  expect(await resolveArxivId('https://arxiv.org/abs/hep-ph/9501234v1')).toBe('hep-ph/9501234v1');
  expect(await resolveArxivIdRich('2401.01234v2')).toEqual({ arxivId: '2401.01234v2' });
  expect(await resolveArxivId('https://arxiv.org/abs/2401.01234/extra')).toBeNull();
  expect(api.search).not.toHaveBeenCalled();
});

it('never selects a paper by its rank in an ambiguous search', async () => {
  for (const total of [2, 1]) {
    vi.mocked(api.search).mockResolvedValueOnce({ total, has_more: total > 1, papers: [{ arxiv_id: '2301.12345' }] } as any);
    expect(await resolveArxivId('Shared title')).toBe(total === 1 ? '2301.12345' : null);
  }
});

it('normalizes surrounding whitespace before routing and never searches on a blank identifier', async () => {
  vi.resetAllMocks();
  vi.mocked(api.getPaper).mockResolvedValueOnce({ recid: '12345', arxiv_id: '2501.01234' } as any);
  expect(await resolveArxivId(' 12345 ')).toBe('2501.01234');
  expect(await resolveArxivId(' ')).toBeNull();
  expect(api.search).not.toHaveBeenCalled();
});
