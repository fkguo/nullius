import { describe, it, expect, vi } from 'vitest';
import { normalizeArxivId, normalizeArxivRevision } from '../src/source/arxivSource.js';
import { getDownloadUrls } from '../src/source/downloadUrls.js';
import { handleToolCall } from '../src/tools/dispatcher.js';

describe('normalizeArxivId', () => {
  it('accepts a bare modern id and strips the version', () => {
    expect(normalizeArxivId('2401.09012')).toBe('2401.09012');
    expect(normalizeArxivId('2401.09012v3')).toBe('2401.09012');
  });

  it('accepts a legacy sub-archive id', () => {
    expect(normalizeArxivId('hep-ph/9501234')).toBe('hep-ph/9501234');
    expect(normalizeArxivId('hep-ph/9501234v2')).toBe('hep-ph/9501234');
  });

  it('extracts the id from abs / pdf / src URLs', () => {
    expect(normalizeArxivId('https://arxiv.org/abs/2301.12345')).toBe('2301.12345');
    expect(normalizeArxivId('https://arxiv.org/pdf/2301.12345')).toBe('2301.12345');
    expect(normalizeArxivId('https://arxiv.org/src/2301.12345')).toBe('2301.12345');
  });

  it('extracts the id from the canonical /e-print/ source URL it now emits', () => {
    // Regression: the package emits arxiv.org/e-print/<id> as source_url, so the
    // normalizer must round-trip its own output (previously only abs|pdf|src).
    expect(normalizeArxivId('https://arxiv.org/e-print/2301.12345')).toBe('2301.12345');
    expect(normalizeArxivId('https://arxiv.org/e-print/2301.12345v2')).toBe('2301.12345');
  });

  it('accepts the arXiv: prefix and rejects non-arxiv input', () => {
    expect(normalizeArxivId('arXiv:2401.09012')).toBe('2401.09012');
    expect(normalizeArxivId('not an id')).toBeNull();
  });
});

describe('exact arXiv revision', () => {
  it.each(['hep-ph/9501234v1', 'math.GT/0309136v2', '2301.01234v12', '2301.01234'])('round trips %s', async id => {
    const urls = await getDownloadUrls({ identifier: 'arXiv:' + id });
    for (const url of [urls.arxiv_source!, urls.arxiv_pdf!, urls.arxiv_pdf! + '.pdf', urls.arxiv_abs!]) {
      expect(normalizeArxivRevision(url)).toBe(id);
      expect(normalizeArxivId(url)).toBe(id.replace(/v\d+$/, ''));
      const result = await handleToolCall('arxiv_paper_source', { arxiv_id: url, mode: 'urls' });
      expect(result.structuredContent?.urls).toMatchObject({ arxiv_id: id });
    }
  });

  it('rejects malformed URLs before any network call', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    try {
      for (const id of [
        'arXiv:garbage', 'arXiv:hep-ph/9501234v0', 'https://notarxiv.org/abs/2301.12345',
        'https://arxiv.org/abs/../2301.12345', 'https://arxiv.org/src/hep-ph/9501234/extra',
        'https://arxiv.org/abs/2301.01234.pdf', 'https://arxiv.org/pdf/2301.01234.pdf/extra',
      ]) {
        expect(normalizeArxivRevision(id)).toBeNull();
        expect((await handleToolCall('arxiv_paper_source', { arxiv_id: id })).isError).toBe(true);
        expect((await getDownloadUrls({ identifier: id, check_availability: true })).source_available).toBeNull();
      }
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
