import { describe, afterEach, expect, it, vi } from 'vitest';
import { handleToolCall } from '../src/tools/dispatcher.js';
import { fetchArxivMetadata, parseArxivAtomEntry, searchArxiv } from '../src/api/searchClient.js';
import { accessPaperSource } from '../src/source/paperSource.js';

const feed = (body: string, count: number) =>
  '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:os="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">' +
  '<os:totalResults>' + count + '</os:totalResults>' + body + '</feed>';
const entry = (id: string) => '<entry xml:lang="en"><title>Paper &amp; supplement</title>' +
  '<id>http://arxiv.org/abs/' + id + '</id><author><name>Example Writer</name></author>' +
  '<arxiv:primary_category term="math.GT"/><category term="math.GT"/></entry>';

afterEach(() => vi.unstubAllGlobals());

describe('Atom protocol and paper identity', () => {
  it.each([
    ['HTML block', '<html><body>try again</body></html>'],
    ['truncated feed', feed(entry('2301.01234'), 1).slice(0, -1)],
    ['broken XML', feed('<entry><title></entry></title>', 1)],
    ['provider error', feed('<entry><title>Error</title><id>https://arxiv.org/api/errors#sample</id></entry>', 1)],
    ['bad entry alongside valid one', feed(entry('2301.01234') + '<entry/>', 2)],
    ['contradictory empty count', feed(entry('2301.01234'), 0)],
    ['missing page', feed('', 1)],
    ['nested error', feed('', 0).replace('>0<', '>0<error/><')],
    ['invalid namespace', feed('', 0).replace('2005/Atom', '2005/html')],
    ['entity declaration', '<!DOCTYPE feed [<!ENTITY x "test">]>' + feed('', 0)],
  ])('reports %s as an upstream failure for both tools', async (_label, body) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
    for (const [tool, args] of [
      ['arxiv_search', { query: 'all:paper' }], ['arxiv_get_metadata', { arxiv_id: '2301.01234' }],
    ] as const) {
      const result = await handleToolCall(tool, args);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).error.code).toBe('UPSTREAM_ERROR');
    }
  });

  it('cannot infer a missing record when the XML parser is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(feed('', 0))));
    vi.stubEnv('PATH', '');
    try {
      await expect(fetchArxivMetadata('2301.01234')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('distinguishes a valid empty feed from an upstream failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(feed('', 0))));
    await expect(fetchArxivMetadata('2301.01234')).resolves.toBeNull();
    await expect(searchArxiv({ query: 'all:paper' })).resolves.toEqual({ total_results: 0, start: 0, entries: [] });
  });

  it('accepts a real Atom entry structure, preserves the revision and validates it for a pinned request', async () => {
    const id = 'hep-ph/9501234v2';
    const fetcher = vi.fn(async () => new Response(feed(entry(id), 1)));
    vi.stubGlobal('fetch', fetcher);
    const metadata = parseArxivAtomEntry(entry(id));
    expect(metadata).toMatchObject({ arxiv_id: id, title: 'Paper & supplement', authors: ['Example Writer'], categories: ['math.GT'] });
    await expect(searchArxiv({ query: 'all:paper' })).resolves.toMatchObject({ total_results: 1, entries: [metadata] });
    await expect(fetchArxivMetadata('hep-ph/9501234')).resolves.toEqual(metadata);
    const result = await accessPaperSource({ mode: 'metadata', identifier: 'https://arxiv.org/e-print/' + id });
    expect(result.metadata?.source_url).toBe('https://arxiv.org/e-print/' + id);
    expect(fetcher.mock.calls.at(-2)?.[0]).toContain('id_list=hep-ph%2F9501234v2');
    await expect(fetchArxivMetadata('hep-ph/9501234v1')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    await expect(fetchArxivMetadata('2301.00001')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });
});

it('rejects a different page and entries beyond the requested limit', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(feed(entry('2301.01234') + entry('2301.12345'), 2))));
  await expect(searchArxiv({ query: 'all:paper', start: 1 })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  await expect(searchArxiv({ query: 'all:paper', max_results: 1 })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
});
