import { beforeEach, describe, expect, it, vi } from 'vitest';
import { notFound, upstreamError } from '@nullius/shared';
import { validateBibliography } from '../../src/tools/research/latex/inspireValidator.js';
import * as api from '../../src/api/client.js';

vi.mock('../../src/api/client.js', () => ({
  getPaper: vi.fn(), getByDoi: vi.fn(), getByArxiv: vi.fn(), search: vi.fn(),
}));
const entry = { type: 'article', key: 'local', journal: 'Phys. Rev. D', volume: '112', pages: '012345--012352' };
const paper = { recid: '71', publication_summary: 'Phys. Rev. D 112 (2025) 012345 [arXiv:2501.12345]' };

describe('bibliography lookup coverage', () => {
  beforeEach(() => vi.resetAllMocks());

  it('honors a zero lookup budget', async () => {
    expect(await validateBibliography([{ ...entry, doi: '10.1/x' }], { max_entries: 0 })).toEqual([]);
    expect(api.getByDoi).not.toHaveBeenCalled();
  });

  it('uses the error code, never digits or words in the message', async () => {
    vi.mocked(api.getByDoi).mockRejectedValueOnce(notFound('Unknown record'))
      .mockRejectedValueOnce(upstreamError('Timeout looking up doi:10.404/x'));
    const entries = ['10.404/x', '10.404/y'].map(doi => ({ key: 'local', type: 'article', doi }));
    expect((await validateBibliography(entries)).map(e => e.status)).toEqual(['not_found', 'error']);
  });

  it('blocks a missing record or conflicting arXiv ID even when a DOI lookup succeeded', async () => {
    const candidate = { key: 'local', type: 'article', doi: '10.1/t', arxiv_id: '2501.12345v1' };
    for (const [recid, arxiv_id, status] of [
      ['', '2501.12345', 'error'], ['12', '2501.12346', 'error'], ['12', '2501.12345', 'matched'],
    ]) {
      vi.mocked(api.getByDoi).mockResolvedValueOnce({ recid, arxiv_id, doi: candidate.doi } as any);
      expect((await validateBibliography([candidate]))[0].status).toBe(status);
    }
  });

  it('checks alternate identifiers attached to the same record', async () => {
    vi.mocked(api.getByDoi).mockResolvedValueOnce({
      recid: '12', doi: '10.1/j', dois: ['10.1/j', '10.1/t'], arxiv_id: '2501.12346', arxiv_ids: ['2501.12345'],
    } as any);
    const candidate = { key: 'local', type: 'article', doi: '10.1/t', arxiv_id: '2501.12345v1' };
    expect((await validateBibliography([candidate]))[0].status).toBe('matched');
  });

  it('tries the second ID on a conclusive miss, and marks unqueryable entries separately', async () => {
    const item = { type: 'article', key: 'local', doi: '10.1234/x', arxiv_id: '2501.12345v1' };
    vi.mocked(api.getByDoi).mockRejectedValueOnce(notFound('Unindexed'));
    vi.mocked(api.getByArxiv).mockResolvedValueOnce({ ...item, recid: '21', arxiv_id: '2501.12345' } as any);
    const rows = await validateBibliography([item, { type: 'article', key: 'local' }]);
    expect(rows[0]).toMatchObject({ status: 'matched', match_method: 'arxiv' });
    expect(rows[1]).toMatchObject({ status: 'error' });
    expect(api.getByArxiv).toHaveBeenCalledTimes(1);
  });

  it('requires the actual journal, volume and first page on a unique hit', async () => {
    for (const [total,hit,status] of [
      [1, paper, 'matched'],
      [2, paper, 'error'],
      [1, { ...paper, publication_summary: 'Phys. Rev. D 112 (2025) 012346' }, 'error'],
    ] as const) {
      vi.mocked(api.search).mockResolvedValueOnce({ total, papers: [hit], has_more: total > 1 } as any);
      expect((await validateBibliography([entry]))[0].status).toBe(status);
      expect(api.search).toHaveBeenLastCalledWith('j Phys.Rev.D,112,012345', { size: 1 });
    }
  });

  it('never treats an interrupted lookup as an empty bibliography match', async () => {
    vi.mocked(api.search).mockRejectedValue(upstreamError('Timeout'));
    const result = await validateBibliography([entry, { type: 'article', key: 'Name:2020xyz' }]);
    expect(result.map(e => e.status)).toEqual(['error', 'error']);
  });
});
