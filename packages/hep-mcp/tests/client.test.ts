/**
 * API Client Tests
 * Tests for INSPIRE API client functions
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock fetch for testing (avoid leaking across test files)
const mockFetch = vi.fn();

// Import after mocking
const clientModule = await import('../src/api/client.js');
const { clearAllCaches } = await import('../src/cache/memoryCache.js');

/** URLs requested from INSPIRE so far, in order. */
function requestedUrls(): string[] {
  return mockFetch.mock.calls.map((call) => String(call[0]));
}

/** The `q` parameter of a requested INSPIRE URL, decoded. */
function requestedQuery(url: string): string | null {
  return new URL(url).searchParams.get('q');
}

describe('API Client', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch as any);
    mockFetch.mockReset();
    clearAllCaches();  // Clear cache before each test
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('search', () => {
    it('should return search results', async () => {
      const mockResponse = {
        hits: {
          total: 1,
          hits: [
            {
              metadata: {
                control_number: '12345',
                titles: [{ title: 'Test Paper' }],
                authors: [{ full_name: 'Test Author' }],
                earliest_date: '2024-01-01',
                citation_count: 10,
              },
            },
          ],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse),
      });

      const result = await clientModule.search('test query');

      expect(result.total).toBe(1);
      expect(result.papers).toHaveLength(1);
      expect(result.papers[0].recid).toBe('12345');
      expect(result.papers[0].title).toBe('Test Paper');
    });

    it('should handle empty results', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ hits: { total: 0, hits: [] } }),
      });

      const result = await clientModule.search('nonexistent');

      expect(result.total).toBe(0);
      expect(result.papers).toHaveLength(0);
    });

    it('should throw on API error', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
      });

      await expect(clientModule.search('test')).rejects.toThrow();
    });

    it('should handle pagination options', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ hits: { total: 100, hits: [{ metadata: { control_number: 21 } }] }, links: { next: 'https://inspirehep.net/api/literature?q=test&sort=mostcited&page=3&size=20' } }),
      });

      const result = await clientModule.search('test', { size: 20, page: 2, sort: 'mostcited' });

      expect(result.has_more).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('size=20'),
        expect.any(Object)
      );
    });

    it('should pass arxiv_categories as a separate URL parameter', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ hits: { total: 0, hits: [] } }),
      });

      await clientModule.search('j:Rev.Mod.Phys.', { arxiv_categories: 'hep-ph' });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const url = String(mockFetch.mock.calls[0]?.[0]);
      const parsed = new URL(url);

      expect(parsed.searchParams.get('q')).toBe('j:Rev.Mod.Phys.');
      expect(parsed.searchParams.get('arxiv_categories')).toBe('hep-ph');
    });

    it('should cache by arxiv_categories (no collisions)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ hits: { total: 0, hits: [] } }),
      });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ hits: { total: 0, hits: [] } }),
      });

      await clientModule.search('j:Rev.Mod.Phys.', { arxiv_categories: 'hep-ph' });
      await clientModule.search('j:Rev.Mod.Phys.', { arxiv_categories: 'hep-th' });

      expect(mockFetch).toHaveBeenCalledTimes(2);

      const url1 = String(mockFetch.mock.calls[0]?.[0]);
      const url2 = String(mockFetch.mock.calls[1]?.[0]);
      expect(url1).toContain('arxiv_categories=hep-ph');
      expect(url2).toContain('arxiv_categories=hep-th');
    });

    it('should extract arXiv ID and DOI', async () => {
      const mockResponse = {
        hits: {
          total: 1,
          hits: [
            {
              metadata: {
                control_number: '12345',
                titles: [{ title: 'Test' }],
                authors: [],
                arxiv_eprints: [{ value: '2301.12345' }],
                dois: [{ value: '10.1103/PhysRevD.100.014001' }],
              },
            },
          ],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse),
      });

      const result = await clientModule.search('test');

      expect(result.papers[0].arxiv_id).toBe('2301.12345');
      expect(result.papers[0].doi).toBe('10.1103/PhysRevD.100.014001');
      expect(result.papers[0].arxiv_url).toBe('https://arxiv.org/abs/2301.12345');
      expect(result.papers[0].doi_url).toBe('https://doi.org/10.1103/PhysRevD.100.014001');
    });
  });

  describe('getPaper', () => {
    it('should return paper details', async () => {
      const mockResponse = {
        metadata: {
          control_number: '12345',
          titles: [{ title: 'Detailed Paper' }],
          authors: [{ full_name: 'Author One' }],
          abstracts: [{ value: 'This is the abstract' }],
          collaborations: [{ value: 'LHCb' }],
          keywords: [{ value: 'pentaquark' }],
          arxiv_eprints: [{ value: '2301.12345', categories: ['hep-ex'] }],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse),
      });

      const paper = await clientModule.getPaper('12345');

      expect(paper.recid).toBe('12345');
      expect(paper.title).toBe('Detailed Paper');
      expect(paper.abstract).toBe('This is the abstract');
      expect(paper.collaborations).toContain('LHCb');
      expect(paper.keywords).toContain('pentaquark');
      expect(paper.arxiv_categories).toContain('hep-ex');
    });
  });

  describe('getReferences', () => {
    it('should return references list', async () => {
      const mockResponse = {
        id: '12345',
        metadata: {
          references: [
            {
              record: { '$ref': 'https://inspirehep.net/api/literature/11111' },
              reference: {
                title: { title: 'Reference Paper 1' },
                authors: [{ full_name: 'Ref Author' }],
                publication_info: { year: 2020 },
              },
            },
            {
              record: { '$ref': 'https://inspirehep.net/api/literature/22222' },
              reference: {
                title: { title: 'Reference Paper 2' },
                authors: [],
              },
            },
          ],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse),
      });

      const refs = await clientModule.getReferences('12345');

      expect(refs).toHaveLength(2);
      expect(refs[0].recid).toBe('11111');
      expect(refs[0].title).toBe('Reference Paper 1');
      expect(refs[1].recid).toBe('22222');
    });

    it('should handle size limit', async () => {
      const mockResponse = {
        id: '12345',
        metadata: {
          references: Array(10).fill({
            record: { '$ref': 'https://inspirehep.net/api/literature/11111' },
            reference: { title: { title: 'Ref' }, authors: [] },
          }),
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse),
      });

      const refs = await clientModule.getReferences('12345', 5);

      expect(refs).toHaveLength(5);
    });
  });

  describe('getCitations', () => {
    it('should return citing papers', async () => {
      const mockResponse = {
        hits: {
          total: 50,
          hits: [
            {
              metadata: {
                control_number: '99999',
                titles: [{ title: 'Citing Paper' }],
                authors: [{ full_name: 'Citing Author' }],
              },
            },
          ],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse),
      });

      const result = await clientModule.getCitations('12345');

      expect(result.total).toBe(50);
      expect(result.papers[0].title).toBe('Citing Paper');
      // Verify the query uses refersto:recid:
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('refersto%3Arecid%3A12345'),
        expect.any(Object)
      );
    });
  });

  describe('getBibtex', () => {
    it('should return bibtex string', async () => {
      const mockBibtex = '@article{Test:2024abc,\n  title={Test Paper}\n}';

      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: () => Promise.resolve(mockBibtex),
      });

      const bibtex = await clientModule.getBibtex(['12345']);

      expect(bibtex).toContain('@article');
      expect(bibtex).toContain('Test Paper');
    });

    it('should handle multiple recids', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: () => Promise.resolve('@article{a}\n@article{b}'),
      });

      await clientModule.getBibtex(['111', '222', '333']);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('recid%3A111'),
        expect.any(Object)
      );
    });
  });

  describe('batchGetPapers', () => {
    it('should batch fetch papers', async () => {
      const mockResponse = {
        hits: {
          total: 2,
          hits: [
            { metadata: { control_number: '111', titles: [{ title: 'Paper 1' }], authors: [] } },
            { metadata: { control_number: '222', titles: [{ title: 'Paper 2' }], authors: [] } },
          ],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse),
      });

      const papers = await clientModule.batchGetPapers(['111', '222']);

      expect(papers).toHaveLength(2);
    });

    it('should handle empty input', async () => {
      const papers = await clientModule.batchGetPapers([]);
      expect(papers).toHaveLength(0);
    });

    it('should deduplicate recids', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ hits: { total: 1, hits: [{ metadata: { control_number: '111', titles: [{ title: 'P' }], authors: [] } }] } }),
      });

      await clientModule.batchGetPapers(['111', '111', '111']);

      // Should only query once for unique recid
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('getAuthor', () => {
    const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });
    // Tokens as INSPIRE indexes them: whitespace, commas and hyphens separate
    // them, an apostrophe stays inside, and a run of dotted initials
    // ("G.W.") is one token of its own.
    const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}'.]+/u).flatMap((piece) => piece.split('-')).filter(Boolean)
      .map((piece) => (/^(\p{L}\.)+\p{L}\.?$/u.test(piece) ? piece : piece.replace(/\.+$/, ''))).filter(Boolean);
    const containsPhrase = (field: string | undefined, phrase: string): boolean => {
      const haystack = words(field ?? '');
      const needle = words(phrase);
      return needle.length > 0 && haystack.some((_, i) => needle.every((word, j) => haystack[i + j] === word));
    };

    type RecordLike = {
      control_number: number;
      stub?: boolean;
      name?: {
        preferred_name?: string;
        value?: string;
        native_names?: string[];
        name_variants?: string[];
        previous_names?: string[];
        numeration?: string;
      };
      ids?: { schema?: string; value?: string }[];
      positions?: { institution?: string; current?: boolean; rank?: string }[];
      advisors?: { name?: string; hidden?: boolean }[];
      arxiv_categories?: string[];
    };

    /**
     * Answer INSPIRE requests from a fixed set of author records, each query
     * form the way INSPIRE answers it: `ids.value:` matches a BAI exactly;
     * `name.preferred_name:"…"` and `name.value:"…"` match a phrase of whole
     * tokens inside the indexed field, so an initial matches no full name; a
     * placeholder record may lack a preferred name; pages are cut at the
     * requested size and the total is reported; the literature index reports a
     * BAI's paper count.
     */
    const serve = (records: RecordLike[], paperCounts: Record<string, number> = {}) => {
      mockFetch.mockImplementation(async (input: string | URL) => {
        const url = new URL(String(input));
        const page = Number(url.searchParams.get('page') ?? 1);
        const size = Number(url.searchParams.get('size') ?? 10);
        const q = url.searchParams.get('q') ?? '';
        const paged = (hits: RecordLike[]) => ok({
          hits: { total: hits.length, hits: hits.slice((page - 1) * size, page * size).map((metadata) => ({ metadata })) },
        });
        if (url.pathname.endsWith('/literature')) return ok({ hits: { total: paperCounts[q.replace(/^a:/, '')] ?? 0, hits: [] } });
        const direct = /\/authors\/(\d+)$/.exec(url.pathname);
        if (direct) {
          const record = records.find((entry) => String(entry.control_number) === direct[1]);
          return record ? ok({ metadata: record }) : { ok: false, status: 404 };
        }
        // The query string syntax of INSPIRE's author search: `field:"phrase"`, phrases joined by OR,
        // and terms joined by AND inside parentheses, `?` standing for any one character.
        const nameTexts = (record: RecordLike, field: string): string[] => (field === 'name.value'
          ? [record.name?.value ?? '']
          : field === 'name.preferred_name'
            ? [record.name?.preferred_name ?? '']
            : field === 'name.previous_names'
              ? record.name?.previous_names ?? []
              : record.name?.name_variants ?? []);
        const clauseMatches = (record: RecordLike, text: string): boolean => {
          const clause = /^(ids\.value|name\.[a-z_]+):"?(.*?)"?$/.exec(text.trim());
          if (!clause) return false;
          const [, field, phrase] = clause;
          if (field === 'ids.value') return Boolean(record.ids?.some((id) => id.schema === 'INSPIRE BAI' && id.value === phrase));
          return nameTexts(record, field).some((value) => containsPhrase(value, phrase));
        };
        // Terms joined by AND and OR, with parentheses for the grouping, as INSPIRE's query string syntax reads them.
        const expressionMatches = (record: RecordLike, field: string, expression: string): boolean => {
          const tokens = expression.match(/\(|\)|AND|OR|[^\s()]+/g) ?? [];
          let at = 0;
          const term = (): boolean => {
            const token = tokens[at++];
            if (token === '(') {
              const inner = alternatives();
              at += 1; // the closing parenthesis
              return inner;
            }
            const haystack = nameTexts(record, field).flatMap((value) => words(value));
            return haystack.some((word) => new RegExp(`^${token.toLowerCase().replace(/\?/g, '.')}$`, 'u').test(word));
          };
          const required = (): boolean => {
            let value = term();
            while (tokens[at] === 'AND') { at += 1; const next = term(); value = next && value; }
            return value;
          };
          const alternatives = (): boolean => {
            let value = required();
            while (tokens[at] === 'OR') { at += 1; const next = required(); value = next || value; }
            return value;
          };
          return alternatives();
        };
        const partMatches = (record: RecordLike, text: string): boolean => {
          const numbers = /^control_number:\((.+)\)$/.exec(text.trim());
          if (numbers) return numbers[1].split(' OR ').includes(String(record.control_number));
          const phraseGroup = /^(name\.[a-z_]+):\((.+\")\)$/.exec(text.trim());
          if (phraseGroup) return phraseGroup[2].split(' OR ').some((phrase) => clauseMatches(record, `${phraseGroup[1]}:${phrase}`));
          const expression = /^(name\.[a-z_]+):(.+)$/.exec(text.trim());
          if (expression && (expression[2].includes('(') || expression[2].includes('?'))) return expressionMatches(record, expression[1], expression[2]);
          return clauseMatches(record, text);
        };
        // Alternatives joined by OR at the top level only; inside parentheses the OR belongs to the field's expression.
        const alternatives: string[] = [];
        let depth = 0; let start = 0;
        for (let i = 0; i < q.length; i += 1) {
          if (q[i] === '(') depth += 1;
          if (q[i] === ')') depth -= 1;
          if (depth === 0 && q.startsWith(' OR ', i)) { alternatives.push(q.slice(start, i)); start = i + 4; i += 3; }
        }
        alternatives.push(q.slice(start));
        if (!alternatives.every((text) => /^(ids\.value|name\.[a-z_]+|control_number):/.test(text.trim()))) return paged([]);
        return paged(records.filter((record) => alternatives.some((text) => partMatches(record, text))));
      });
    };

    const author = (control_number: number, overrides: Record<string, unknown> = {}): RecordLike => ({
      control_number,
      name: { preferred_name: 'Ann Example', value: 'Example, Ann', native_names: [] },
      ids: [{ schema: 'INSPIRE BAI', value: 'Ann.Example.1' }],
      positions: [{ institution: 'Example University', current: true, rank: 'PHD' }],
      advisors: [{ name: 'Example, Advisor', hidden: false }, { name: 'Hidden, Advisor', hidden: true }],
      arxiv_categories: ['hep-ph'],
      ...overrides,
    });
    const placeholder = (control_number: number, bai: string): RecordLike => ({
      control_number,
      stub: true,
      name: { value: 'Example, Ann' },
      ids: [{ schema: 'INSPIRE BAI', value: bai }],
    });
    const secondAuthor = (): RecordLike => author(12, {
      positions: [{ institution: 'Other University', current: true }],
      ids: [{ schema: 'INSPIRE BAI', value: 'Ann.Example.2' }],
    });
    const similarName = (): RecordLike => author(13, {
      name: { preferred_name: 'Anna Example', value: 'Example, Anna' },
      ids: [{ schema: 'INSPIRE BAI', value: 'Anna.Example.1' }],
    });
    // Records whose index carries a middle name or a middle initial, as INSPIRE stores them.
    const middleNamed: RecordLike = { control_number: 41, name: { preferred_name: 'Dana Jordan Grayson', value: 'Grayson, Dana Jordan' }, ids: [{ schema: 'INSPIRE BAI', value: 'Dana.J.Grayson.1' }], positions: [] };
    const otherDana: RecordLike = { control_number: 42, name: { preferred_name: 'Dana Grayson', value: 'Grayson, Dana' }, ids: [{ schema: 'INSPIRE BAI', value: 'D.Grayson.37' }], positions: [] };
    const tobias: RecordLike = { control_number: 43, name: { preferred_name: 'Tobias A. Whitfield', value: 'Whitfield, Tobias A.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Tobias.A.Whitfield.1' }], positions: [] };
    const theo: RecordLike = { control_number: 44, name: { preferred_name: 'T.R. Whitfield', value: 'Whitfield, T.R.' }, ids: [{ schema: 'INSPIRE BAI', value: 'T.R.Whitfield.1' }], positions: [] };
    const particleSurnames = (): RecordLike[] => [
      { control_number: 51, name: { preferred_name: 'Emilio de Rosa', value: 'de Rosa, Emilio' }, ids: [{ schema: 'INSPIRE BAI', value: 'E.De.Rosa.1' }], positions: [] },
      { control_number: 52, name: { value: 'de la Cruz, Maria' }, ids: [{ schema: 'INSPIRE BAI', value: 'Maria.de.la.Cruz.1' }], positions: [] },
    ];
    const commonBearers = (zed: number): RecordLike[] => [
      author(31, { name: { preferred_name: 'Ann Common', value: 'Common, Ann' }, ids: [{ schema: 'INSPIRE BAI', value: 'Ann.Common.1' }] }),
      ...Array.from({ length: zed }, (_, i) => author(5000 + i, {
        name: { preferred_name: 'Zed Common', value: 'Common, Zed' },
        ids: [{ schema: 'INSPIRE BAI', value: `Zed.Common.${i + 1}` }],
      })),
    ];
    const authorQueries = () => requestedUrls().filter((url) => url.includes('/api/authors?')).map(requestedQuery);
    /** The queries of a lookup without the ones that close every lookup, for assertions on what precedes them. */
    const beforeClosing = (typed: string, queries: string[]): string[] => queries.filter((query) => !closingQueries(typed).includes(query));

    /**
     * The queries that close every name lookup, written out here independently
     * of the client: the accent-insensitive one over the typed words, then the
     * ones that ask each word of five to eight letters as two words at every
     * split, as exact phrases under both readings of the typed name (only the
     * given names when a comma settles the reading).
     */
    const closingQueries = (typed: string): string[] => {
      const suffix = /^(jr|sr)\.?$/i;
      const roman = /^(I|II|III|IV|VI|VII|VIII)$/;
      const segments = typed.split(',').map((segment) => segment.trim()).filter(Boolean);
      const dropSuffix = (words: string[]): string[] => {
        const kept = [...words];
        while (kept.length > 1 && (suffix.test(kept[kept.length - 1]) || roman.test(kept[kept.length - 1]))) kept.pop();
        return kept;
      };
      const withComma = segments.length >= 2 && !segments.slice(1).every((segment) => suffix.test(segment));
      const givenFromComma = withComma
        ? dropSuffix(segments.slice(1).filter((segment) => !suffix.test(segment)).join(' ').split(' ').filter(Boolean))
        : [];
      const words = withComma
        ? [...givenFromComma, ...segments[0].split(' ').filter(Boolean)]
        : dropSuffix(segments.join(' ').split(' ').filter(Boolean));
      if (words.length === 0) return [];

      const letters = new Set([...'acdegilnorstuyz']);
      const ascii: Record<string, string> = { 'ß': 'ss', 'ẞ': 'ss', 'ø': 'o', 'Ø': 'O', 'æ': 'ae', 'Æ': 'Ae', 'œ': 'oe', 'Œ': 'Oe', 'ł': 'l', 'Ł': 'L', 'đ': 'dj', 'Đ': 'Dj', 'ð': 'd', 'Ð': 'D', 'þ': 'th', 'Þ': 'Th', 'ı': 'i', 'İ': 'I' };
      const spelled = (word: string): string => word.replace(/[ßẞøØæÆœŒłŁđĐðÐþÞıİ]/g, (letter) => ascii[letter])
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
      const parts = (word: string): string[] => spelled(word).split(/[^\p{L}\p{N}']+/u).filter((part) => part.length >= 2);
      const masked = (part: string): string => {
        const all = [...part].every((letter) => letters.has(letter.toLowerCase()));
        return [...part].map((letter, i) => (letters.has(letter.toLowerCase()) && !(all && i === 0) ? '?' : letter)).join('');
      };

      const groups = words.map((word) => parts(word)).filter((found) => found.length > 0)
        .map((found) => `(${found.map(masked).join(' AND ')})`);
      const queries: string[] = [];
      if (groups.length >= 2 && groups.length <= 8) {
        const expression = `(${groups.join(' AND ')})`;
        queries.push(`name.value:${expression} OR name.name_variants:${expression} OR name.previous_names:${expression}`);
      }

      if (words.length >= 2 && words.length <= 8) {
        const pairs: { preferred: string; indexed: string }[] = [];
        const seen = new Set<string>();
        const addPair = (family: string, given: string): void => {
          const preferred = `"${given} ${family}"`;
          const indexed = `"${family}, ${given}"`;
          const key = `${preferred}\0${indexed}`;
          if (!seen.has(key)) {
            seen.add(key);
            pairs.push({ preferred, indexed });
          }
        };
        const transformGiven = (family: string, givenWords: string[]): void => {
          givenWords.forEach((word, index) => {
            if (!word.includes('-')) return;
            const joined = spelled(word).replace(/-/g, '');
            if (joined.length >= 2) addPair(family, givenWords.map((w, i) => (i === index ? joined : w)).join(' '));
          });
          for (let i = 0; i + 1 < givenWords.length; i += 1) {
            const a = givenWords[i];
            const b = givenWords[i + 1];
            if (/[-'.]/.test(a) || /[-'.]/.test(b)) continue;
            if (a.length < 2 || a.length > 6 || b.length < 2 || b.length > 6 || a.length + b.length > 10) continue;
            addPair(family, [...givenWords.slice(0, i), `${spelled(a)}${spelled(b)}`, ...givenWords.slice(i + 2)].join(' '));
          }
          givenWords.forEach((word, index) => {
            if (/[-'.]/.test(word)) return;
            const found = parts(word);
            if (found.length !== 1 || found[0].length < 5 || found[0].length > 8) return;
            for (let at = 2; at <= found[0].length - 2; at += 1) {
              addPair(family, givenWords.map((w, i) => (i === index ? `${found[0].slice(0, at)} ${found[0].slice(at)}` : w)).join(' '));
            }
          });
        };
        if (withComma) {
          transformGiven(segments[0], givenFromComma);
        } else {
          const maxFamily = Math.min(3, words.length - 1);
          for (let familyLen = 1; familyLen <= maxFamily; familyLen += 1) {
            const splitAt = words.length - familyLen;
            transformGiven(words.slice(splitAt).join(' '), words.slice(0, splitAt));
          }
          transformGiven(words[0], words.slice(1));
        }
        for (let i = 0, count = 0; i < pairs.length && count < 2; i += 12, count += 1) {
          const group = pairs.slice(i, i + 12);
          const preferred = group.map((p) => p.preferred);
          const indexed = group.map((p) => p.indexed);
          const previous = [...new Set([...preferred, ...indexed])];
          queries.push(
            `name.preferred_name:(${preferred.join(' OR ')}) OR name.value:(${indexed.join(' OR ')}) OR name.name_variants:(${indexed.join(' OR ')}) OR name.previous_names:(${previous.join(' OR ')})`,
          );
        }
      }
      return queries;
    };

    it('should get author by BAI', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          hits: {
            total: 1,
            hits: [
              {
                metadata: {
                  control_number: '1000',
                  name: { preferred_name: 'Evan Halden', value: 'Halden, Evan' },
                  ids: [
                    { schema: 'INSPIRE BAI', value: 'E.Halden.1' },
                    { schema: 'ORCID', value: '0000-0001-2345-6789' },
                  ],
                  positions: [{ institution: 'IAS Princeton', current: true }],
                },
              },
            ],
          },
        }),
      });

      const author = await clientModule.getAuthor('E.Halden.1');

      expect(author.name).toBe('Evan Halden');
      expect(author.bai).toBe('E.Halden.1');
      expect(author.orcid).toBe('0000-0001-2345-6789');
    });

    it('counts the papers of a BAI instead of reporting a made-up statistic', async () => {
      serve([author(11)], { 'Ann.Example.1': 7 });

      const result = await clientModule.getAuthor('Ann.Example.1');

      expect(requestedUrls().map(requestedQuery)).toEqual(['ids.value:Ann.Example.1', 'a:Ann.Example.1']);
      expect(result).toMatchObject({ matched_by: 'bai', resolved: true, ambiguous: false, paper_count: 7 });
      expect(result).not.toHaveProperty('stats');
    });

    it.each([{ ids: [] }, { ids: [{ schema: 'ORCID', value: '0000-7777-6665-5557' }] }])('does not query an author with an unverified ORCID (%j)', async ({ ids }) => {
      mockFetch.mockResolvedValueOnce(Response.json({
        metadata: { control_number: 123, name: { preferred_name: 'Test' },
          ids: [...ids, { schema: 'INSPIRE BAI', value: 'Wrong.Person.1' }], positions: [] },
      }));
      await expect(clientModule.getAuthorPapers('0000-7777-6665-5549')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('should get author by ORCID', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          metadata: { name: { preferred_name: 'Test Author' }, ids: [{ schema: 'ORCID', value: '0000-0001-2345-6789' }], positions: [] },
        }),
      });

      const author = await clientModule.getAuthor('0000-0001-2345-6789');

      expect(author.name).toBe('Test Author');
      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining('/orcid/'), expect.any(Object));
    });

    it('skips placeholder records instead of returning the first hit of a name search', async () => {
      serve([placeholder(9001, 'A.Example.9'), author(11), similarName()], { 'Ann.Example.1': 7 });

      const result = await clientModule.getAuthor('Ann Example');

      // One query per indexed name form; never the loose search that lists placeholders first.
      // The queries on "Last, First" come first, then the preferred name, then the preferred name of a record
      // whose family name was typed first, then the whole name read as a family name.
      expect(authorQueries()).toEqual(['name.value:"Example, Ann" OR name.name_variants:"Example, Ann" OR name.previous_names:"Example, Ann"', 'name.preferred_name:"Ann Example" OR name.previous_names:"Ann Example"', 'name.preferred_name:"Example Ann" OR name.previous_names:"Example Ann"', 'name.value:"Ann, Example" OR name.name_variants:"Ann, Example" OR name.previous_names:"Ann, Example"', 'name.value:"Ann Example" OR name.name_variants:"Ann Example" OR name.previous_names:"Ann Example"',
        ...closingQueries("Ann Example"),
      ]);
      expect(result).toMatchObject({
        matched_by: 'name',
        resolved: true,
        ambiguous: false,
        recid: 11,
        bai: 'Ann.Example.1',
        paper_count: 7,
        affiliations: [{ name: 'Example University' }],
        // advisors flagged hidden by INSPIRE are not exposed
        advisors: ['Example, Advisor'],
      });
      expect(result.candidates).toHaveLength(1);
    });

    it('drops a placeholder even when it carries a preferred name', async () => {
      serve([{ control_number: 9002, stub: true, name: { preferred_name: 'G.W. Example', value: 'Example, G.W.' }, ids: [{ schema: 'INSPIRE BAI', value: 'G.W.Example.1' }] }]);

      await expect(clientModule.getAuthor('G.W. Example')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('reports every real record carrying a name instead of choosing one', async () => {
      serve([placeholder(9001, 'A.Example.9'), author(11), secondAuthor()], { 'Ann.Example.1': 3, 'Ann.Example.2': 9 });

      const result = await clientModule.getAuthor('Ann Example');

      expect(result).toMatchObject({ matched_by: 'name', resolved: false, ambiguous: true });
      expect(result).not.toHaveProperty('bai');
      expect(result).not.toHaveProperty('name');
      expect(result.candidates.map((candidate) => candidate.recid)).toEqual([12, 11]);
      expect(result.candidates[0]).toMatchObject({ bai: 'Ann.Example.2', paper_count: 9, affiliations: [{ name: 'Other University' }] });
      expect(result.note).toBe('Several INSPIRE authors carry this name; choose one by affiliation or advisor and pass its BAI or record id.');
    });

    it('does not fetch paper counts for a name carried by many authors', async () => {
      const many = Array.from({ length: 6 }, (_, i) => author(20 + i, { ids: [{ schema: 'INSPIRE BAI', value: `Ann.Example.${i + 20}` }] }));
      serve(many);

      const result = await clientModule.getAuthor('Ann Example');

      expect(requestedUrls()).toHaveLength(7);
      expect(result.candidates).toHaveLength(6);
      expect(result.candidates.every((candidate) => !('paper_count' in candidate))).toBe(true);
      expect(result.note).toContain('paper counts were not fetched');
    });

    it('matches a family name alone and reports all of its bearers', async () => {
      serve([author(11), similarName()], { 'Ann.Example.1': 3, 'Anna.Example.1': 5 });

      const result = await clientModule.getAuthor('Example');

      // Then the accent-insensitive query over the typed word.
      expect(authorQueries()).toEqual(['name.preferred_name:"Example" OR name.previous_names:"Example"', 'name.value:"Example" OR name.name_variants:"Example" OR name.previous_names:"Example"',
        ...closingQueries("Example"),
      ]);
      expect(result).toMatchObject({ ambiguous: true });
      expect(result.candidates.map((candidate) => candidate.bai)).toEqual(['Anna.Example.1', 'Ann.Example.1']);
    });

    it('accepts the "Last, First" form', async () => {
      const record = author(11, { name: { preferred_name: 'Ann-Beth Example', value: 'Example, Ann-Beth' }, ids: [{ schema: 'INSPIRE BAI', value: 'Ann.Beth.Example.1' }] });
      serve([record], { 'Ann.Beth.Example.1': 1 });

      const result = await clientModule.getAuthor('Example, Ann-Beth');

      expect(authorQueries()).toEqual(['name.value:"Example, Ann-Beth" OR name.name_variants:"Example, Ann-Beth" OR name.previous_names:"Example, Ann-Beth"', 'name.preferred_name:"Ann-Beth Example" OR name.previous_names:"Ann-Beth Example"',
        ...closingQueries("Example, Ann-Beth"),
      ]);
      expect(result).toMatchObject({ resolved: true, bai: 'Ann.Beth.Example.1' });
    });

    // Given names typed as initials match no stored form of the name, so the
    // exact queries come back empty and the record has to be found by family
    // name and told apart afterwards.
    it('finds a person whose given names were typed as initials', async () => {
      const record = author(11, { name: { preferred_name: 'Ann-Beth Example', value: 'Example, Ann-Beth' }, ids: [{ schema: 'INSPIRE BAI', value: 'Ann.Beth.Example.1' }] });
      serve([record, author(12), similarName()], { 'Ann.Beth.Example.1': 1 });

      const result = await clientModule.getAuthor('Example, A. B.');

      // A name typed with a comma is not tried as a family name on its own.
      expect(requestedUrls().map(requestedQuery)).toEqual([
        'name.value:"Example, A. B." OR name.name_variants:"Example, A. B." OR name.previous_names:"Example, A. B."',
        'name.preferred_name:"A. B. Example" OR name.previous_names:"A. B. Example"',
        'name.preferred_name:"Example" OR name.previous_names:"Example"',
        'name.value:"Example" OR name.name_variants:"Example" OR name.previous_names:"Example"',
        ...closingQueries("Example, A. B."),
        'a:Ann.Beth.Example.1',
      ]);
      expect(result).toMatchObject({ resolved: true, ambiguous: false, bai: 'Ann.Beth.Example.1' });
      expect(result.candidates).toHaveLength(1);
    });

    // The index shows where a record's family name starts, so a middle name
    // may be typed in full, as an initial, or left out; it is the first given
    // name that has to agree.
    it('denotes a record with a middle name however the middle name is typed', async () => {
      serve([middleNamed, otherDana], { 'Dana.J.Grayson.1': 270, 'D.Grayson.37': 4 });

      const both = await clientModule.getAuthor('Dana Grayson');
      // The shorter name denotes two records and is not resolved for either.
      expect(both).toMatchObject({ resolved: false, ambiguous: true });
      // Candidates are listed by paper count.
      expect(both.candidates.map((candidate) => candidate.bai)).toEqual(['Dana.J.Grayson.1', 'D.Grayson.37']);

      mockFetch.mockClear();
      const initial = await clientModule.getAuthor('Dana J. Grayson');
      // Typed without a comma, a three-word name also tries a family name of two words and the whole name.
      // The first given name is spelled out, so the exact queries are complete
      // and the family name alone is not searched, under either reading of the name.
      expect(authorQueries()).toEqual([
        'name.value:"Grayson, Dana J." OR name.name_variants:"Grayson, Dana J." OR name.previous_names:"Grayson, Dana J."',
        'name.value:"J. Grayson, Dana" OR name.name_variants:"J. Grayson, Dana" OR name.previous_names:"J. Grayson, Dana"',
        'name.preferred_name:"Dana J. Grayson" OR name.previous_names:"Dana J. Grayson"',
        'name.value:"Grayson, Dana" OR name.name_variants:"Grayson, Dana" OR name.previous_names:"Grayson, Dana"',
        // The preferred name for a record whose family name was typed first, under every reading of it.
        'name.preferred_name:"J. Grayson Dana" OR name.previous_names:"J. Grayson Dana"',
        'name.value:"Dana, J. Grayson" OR name.name_variants:"Dana, J. Grayson" OR name.previous_names:"Dana, J. Grayson"',
        'name.preferred_name:"Grayson Dana J." OR name.previous_names:"Grayson Dana J."',
        'name.value:"Dana J., Grayson" OR name.name_variants:"Dana J., Grayson" OR name.previous_names:"Dana J., Grayson"',
        'name.value:"Dana J. Grayson" OR name.name_variants:"Dana J. Grayson" OR name.previous_names:"Dana J. Grayson"',
        ...closingQueries("Dana J. Grayson"),
      ]);
      expect(initial).toMatchObject({ resolved: true, ambiguous: false, bai: 'Dana.J.Grayson.1', paper_count: 270 });

      mockFetch.mockClear();
      const bothInitials = await clientModule.getAuthor('D. J. Grayson');
      // The first given name is an initial, so the family name alone is searched
      // after the exact queries, under every reading of it.
      expect(authorQueries()).toEqual([
        'name.value:"Grayson, D. J." OR name.name_variants:"Grayson, D. J." OR name.previous_names:"Grayson, D. J."',
        'name.value:"J. Grayson, D." OR name.name_variants:"J. Grayson, D." OR name.previous_names:"J. Grayson, D."',
        'name.preferred_name:"D. J. Grayson" OR name.previous_names:"D. J. Grayson"',
        'name.preferred_name:"J. Grayson D." OR name.previous_names:"J. Grayson D."',
        'name.value:"D., J. Grayson" OR name.name_variants:"D., J. Grayson" OR name.previous_names:"D., J. Grayson"',
        'name.preferred_name:"Grayson D. J." OR name.previous_names:"Grayson D. J."',
        'name.value:"D. J., Grayson" OR name.name_variants:"D. J., Grayson" OR name.previous_names:"D. J., Grayson"',
        'name.value:"D. J. Grayson" OR name.name_variants:"D. J. Grayson" OR name.previous_names:"D. J. Grayson"',
        'name.preferred_name:"J. Grayson" OR name.previous_names:"J. Grayson"',
        'name.value:"J. Grayson" OR name.name_variants:"J. Grayson" OR name.previous_names:"J. Grayson"',
        'name.preferred_name:"Grayson" OR name.previous_names:"Grayson"',
        'name.value:"Grayson" OR name.name_variants:"Grayson" OR name.previous_names:"Grayson"',
        ...closingQueries("D. J. Grayson"),
      ]);
      expect(bothInitials).toMatchObject({ resolved: true, bai: 'Dana.J.Grayson.1' });

      mockFetch.mockClear();
      // A middle name on its own denotes nobody.
      await expect(clientModule.getAuthor('Jordan Grayson')).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Author not found' });
    });

    it('does not let a middle initial pass for a first name', async () => {
      serve([tobias, theo]);

      await expect(clientModule.getAuthor('A. Whitfield')).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Author not found' });

      mockFetch.mockClear();
      const both = await clientModule.getAuthor('T. Whitfield');
      expect(both).toMatchObject({ resolved: false, ambiguous: true });
      // Both are denoted, and the one stored with a full first name is only found by the family-name search.
      expect(both.candidates.map((candidate) => candidate.bai).sort()).toEqual(['T.R.Whitfield.1', 'Tobias.A.Whitfield.1']);
      expect(beforeClosing('T. Whitfield', authorQueries()).slice(-2)).toEqual(['name.preferred_name:"Whitfield" OR name.previous_names:"Whitfield"', 'name.value:"Whitfield" OR name.name_variants:"Whitfield" OR name.previous_names:"Whitfield"']);

      mockFetch.mockClear();
      const full = await clientModule.getAuthor('Tobias A. Whitfield');
      expect(full).toMatchObject({ resolved: true, bai: 'Tobias.A.Whitfield.1' });
    });

    // Particles of a family name are no given names: an initial before a bare
    // last word denotes nobody, while the particle typed with it does.
    it('does not read the particles of a family name as given names', async () => {
      serve(particleSurnames(), { 'E.De.Rosa.1': 60, 'Maria.de.la.Cruz.1': 2 });

      await expect(clientModule.getAuthor('D. Rosa')).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Author not found' });
      await expect(clientModule.getAuthor('L. Cruz')).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Author not found' });

      mockFetch.mockClear();
      expect(await clientModule.getAuthor('Emilio de Rosa')).toMatchObject({ resolved: true, bai: 'E.De.Rosa.1', paper_count: 60 });
      mockFetch.mockClear();
      expect(await clientModule.getAuthor('E. de Rosa')).toMatchObject({ resolved: true, bai: 'E.De.Rosa.1' });
      mockFetch.mockClear();
      expect(await clientModule.getAuthor('de la Cruz, M.')).toMatchObject({ resolved: true, bai: 'Maria.de.la.Cruz.1' });
      mockFetch.mockClear();
      expect(await clientModule.getAuthor('M. de la Cruz')).toMatchObject({ resolved: true, bai: 'Maria.de.la.Cruz.1' });
    });

    it('finds a family name of several words typed on its own', async () => {
      serve(particleSurnames());

      const result = await clientModule.getAuthor('de la Cruz');

      expect(authorQueries()).toEqual([
        'name.value:"Cruz, de la" OR name.name_variants:"Cruz, de la" OR name.previous_names:"Cruz, de la"',
        'name.value:"la Cruz, de" OR name.name_variants:"la Cruz, de" OR name.previous_names:"la Cruz, de"',
        'name.preferred_name:"de la Cruz" OR name.previous_names:"de la Cruz"',
        'name.preferred_name:"la Cruz de" OR name.previous_names:"la Cruz de"',
        'name.value:"de, la Cruz" OR name.name_variants:"de, la Cruz" OR name.previous_names:"de, la Cruz"',
        'name.preferred_name:"Cruz de la" OR name.previous_names:"Cruz de la"',
        'name.value:"de la, Cruz" OR name.name_variants:"de la, Cruz" OR name.previous_names:"de la, Cruz"',
        'name.value:"de la Cruz" OR name.name_variants:"de la Cruz" OR name.previous_names:"de la Cruz"',
        ...closingQueries("de la Cruz"),
      ]);
      expect(result).toMatchObject({ resolved: true, ambiguous: false, recid: 52, bai: 'Maria.de.la.Cruz.1' });
    });

    it('tries a family name of several words when the name was typed without a comma', async () => {
      serve(particleSurnames());

      await clientModule.getAuthor('Maria de la Cruz');

      expect(authorQueries()).toEqual([
        'name.value:"Cruz, Maria de la" OR name.name_variants:"Cruz, Maria de la" OR name.previous_names:"Cruz, Maria de la"',
        'name.value:"la Cruz, Maria de" OR name.name_variants:"la Cruz, Maria de" OR name.previous_names:"la Cruz, Maria de"',
        'name.value:"de la Cruz, Maria" OR name.name_variants:"de la Cruz, Maria" OR name.previous_names:"de la Cruz, Maria"',
        'name.preferred_name:"Maria de la Cruz" OR name.previous_names:"Maria de la Cruz"',
        'name.preferred_name:"de la Cruz Maria" OR name.previous_names:"de la Cruz Maria"',
        'name.value:"Maria, de la Cruz" OR name.name_variants:"Maria, de la Cruz" OR name.previous_names:"Maria, de la Cruz"',
        'name.preferred_name:"la Cruz Maria de" OR name.previous_names:"la Cruz Maria de"',
        'name.value:"Maria de, la Cruz" OR name.name_variants:"Maria de, la Cruz" OR name.previous_names:"Maria de, la Cruz"',
        'name.preferred_name:"Cruz Maria de la" OR name.previous_names:"Cruz Maria de la"',
        'name.value:"Maria de la, Cruz" OR name.name_variants:"Maria de la, Cruz" OR name.previous_names:"Maria de la, Cruz"',
        'name.value:"Maria de la Cruz" OR name.name_variants:"Maria de la Cruz" OR name.previous_names:"Maria de la Cruz"',
        ...closingQueries("Maria de la Cruz"),
      ]);
    });

    it('asks the preferred name of a record whose index stores only an initial', async () => {
      serve([{ control_number: 78, name: { preferred_name: 'Ann-Beth Example', value: 'Example, A.' }, ids: [{ schema: 'INSPIRE BAI', value: 'A.Example.1' }], positions: [] }]);

      // Found through the preferred name, where the given name is spelled out.
      expect(await clientModule.getAuthor('Ann-Beth Example')).toMatchObject({ resolved: true, bai: 'A.Example.1' });
      expect(await clientModule.getAuthor('Example, Ann-Beth')).toMatchObject({ resolved: true, bai: 'A.Example.1' });
    });

    it('does not match a record whose family name differs', async () => {
      serve([author(11, { name: { preferred_name: 'Ann Sample', value: 'Sample, Ann' } })]);

      await expect(clientModule.getAuthor('Ann Example')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('reads a digit string, zero padding aside, as an author record id, and an author-page URL as the same record', async () => {
      serve([author(11)], { 'Ann.Example.1': 7 });

      const byId = await clientModule.getAuthor('11');
      const padded = await clientModule.getAuthor('0000000011');
      const byUrl = await clientModule.getAuthor('https://inspirehep.net/authors/00011/');

      expect(requestedUrls().filter((url) => url.endsWith('/api/authors/11'))).toHaveLength(3);
      for (const result of [byId, padded, byUrl]) {
        expect(result).toMatchObject({
          matched_by: 'author_recid',
          resolved: true,
          recid: 11,
          bai: 'Ann.Example.1',
          paper_count: 7,
          inspire_url: 'https://inspirehep.net/authors/11',
        });
      }
    });

    it('marks a placeholder record reached by its id as such', async () => {
      serve([placeholder(9001, 'A.Example.9')], { 'A.Example.9': 0 });

      const result = await clientModule.getAuthor('9001');

      expect(result).toMatchObject({ resolved: true, stub: true, bai: 'A.Example.9', paper_count: 0 });
      expect(result.note).toContain('placeholder');
    });

    it('does not resolve a name carried only by placeholder records', async () => {
      serve([placeholder(9001, 'A.Example.9')]);

      await expect(clientModule.getAuthor('Ann Example')).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Author not found' });
      // The fielded forms, then the accent-insensitive query.
      expect(authorQueries()).toEqual([
        'name.value:"Example, Ann" OR name.name_variants:"Example, Ann" OR name.previous_names:"Example, Ann"',
        'name.preferred_name:"Ann Example" OR name.previous_names:"Ann Example"',
        'name.preferred_name:"Example Ann" OR name.previous_names:"Example Ann"',
        'name.value:"Ann, Example" OR name.name_variants:"Ann, Example" OR name.previous_names:"Ann, Example"',
        'name.value:"Ann Example" OR name.name_variants:"Ann Example" OR name.previous_names:"Ann Example"',
        ...closingQueries("Ann Example"),
      ]);
    });

    it('reports an author record id that INSPIRE does not have', async () => {
      serve([]);

      await expect(clientModule.getAuthor('123456')).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: expect.stringContaining('No INSPIRE author record has the id 123456'),
      });
    });

    // A search cut off at the record cap may have left a second person with the
    // same name unexamined, so one found candidate is not a resolution.
    it('resolves a name found once when its search read every matching record', async () => {
      serve(commonBearers(99), { 'Ann.Common.1': 4 });

      const result = await clientModule.getAuthor('A. Common');

      expect(authorQueries()).toEqual([
        'name.value:"Common, A." OR name.name_variants:"Common, A." OR name.previous_names:"Common, A."',
        'name.preferred_name:"A. Common" OR name.previous_names:"A. Common"',
        'name.preferred_name:"Common A." OR name.previous_names:"Common A."',
        'name.value:"A., Common" OR name.name_variants:"A., Common" OR name.previous_names:"A., Common"',
        'name.value:"A. Common" OR name.name_variants:"A. Common" OR name.previous_names:"A. Common"',
        'name.preferred_name:"Common" OR name.previous_names:"Common"',
        'name.value:"Common" OR name.name_variants:"Common" OR name.previous_names:"Common"',
        ...closingQueries("A. Common"),
      ]);
      expect(result).toMatchObject({ resolved: true, ambiguous: false, bai: 'Ann.Common.1', paper_count: 4 });
    });

    it('does not resolve a name whose search was cut off at the record cap', async () => {
      serve(commonBearers(100), { 'Ann.Common.1': 4 });

      const result = await clientModule.getAuthor('A. Common');

      // The cut-off search ends the lookup; the family-name form under "value" is not sent.
      expect(authorQueries()).toEqual([
        'name.value:"Common, A." OR name.name_variants:"Common, A." OR name.previous_names:"Common, A."',
        'name.preferred_name:"A. Common" OR name.previous_names:"A. Common"',
        'name.preferred_name:"Common A." OR name.previous_names:"Common A."',
        'name.value:"A., Common" OR name.name_variants:"A., Common" OR name.previous_names:"A., Common"',
        'name.value:"A. Common" OR name.name_variants:"A. Common" OR name.previous_names:"A. Common"',
        'name.preferred_name:"Common" OR name.previous_names:"Common"',
        ...closingQueries("A. Common"),
      ]);
      expect(result.candidates.map((candidate) => candidate.bai)).toEqual(['Ann.Common.1']);
      expect(result).toMatchObject({ resolved: false, ambiguous: true });
      expect(result).not.toHaveProperty('bai');
      expect(result.note).toContain('may be incomplete and no single author was chosen');
    });

    // A compound or apostrophised family name is one written word; a typed
    // given name plus family name is not that word, even when its tokens are.
    it('does not mistake a given name and family name for a compound or apostrophised family name', async () => {
      serve([
        { control_number: 71, name: { preferred_name: 'Javier Martin-Rueda', value: 'Martin-Rueda, Javier' }, ids: [{ schema: 'INSPIRE BAI', value: 'J.Martin.Rueda.1' }], positions: [] },
        { control_number: 72, name: { preferred_name: "Gera 't Hart", value: "'t Hart, Gera" }, ids: [{ schema: 'INSPIRE BAI', value: 'G.tHart.1' }], positions: [] },
      ]);

      // "Martin Rueda" is read as given "Martin", family "Rueda": not the compound family name.
      await expect(clientModule.getAuthor('Martin Rueda')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(clientModule.getAuthor('Rueda, Martin')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      // "T. Hart" is read as an initial and a family name: not the particle "'t".
      await expect(clientModule.getAuthor('T. Hart')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(clientModule.getAuthor('Hart, T.')).rejects.toMatchObject({ code: 'NOT_FOUND' });

      // The family names themselves denote their bearers.
      expect(await clientModule.getAuthor('Martin-Rueda')).toMatchObject({ resolved: true, bai: 'J.Martin.Rueda.1' });
      expect(await clientModule.getAuthor("'t Hart")).toMatchObject({ resolved: true, bai: 'G.tHart.1' });
      expect(await clientModule.getAuthor("Gera 't Hart")).toMatchObject({ resolved: true, bai: 'G.tHart.1' });
      expect(await clientModule.getAuthor('Javier Martin-Rueda')).toMatchObject({ resolved: true, bai: 'J.Martin.Rueda.1' });
    });

    // Initials written together or hyphen-joined are the common physics
    // notation; INSPIRE's phrase queries match none of them, so the record is
    // sought by family name.
    it('reads joined and hyphen-joined initials as initials', async () => {
      serve([
        { control_number: 73, name: { preferred_name: 'Mika Elias Peskoe', value: 'Peskoe, Mika Elias' }, ids: [{ schema: 'INSPIRE BAI', value: 'M.E.Peskoe.1' }], positions: [] },
        { control_number: 74, name: { value: 'Example, Kai-Len' }, ids: [{ schema: 'INSPIRE BAI', value: 'Kai.Len.Example.1' }], positions: [] },
        { control_number: 75, name: { preferred_name: 'Ivo-R. Meissner', value: 'Meissner, Ivo-R.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Ivo.R.Meissner.1' }], positions: [] },
      ]);

      expect(await clientModule.getAuthor('M.E. Peskoe')).toMatchObject({ resolved: true, bai: 'M.E.Peskoe.1' });
      expect(await clientModule.getAuthor('M. E. Peskoe')).toMatchObject({ resolved: true, bai: 'M.E.Peskoe.1' });
      // A given name hyphenated with an initial.
      expect(await clientModule.getAuthor('K.-L. Example')).toMatchObject({ resolved: true, bai: 'Kai.Len.Example.1' });
      expect(await clientModule.getAuthor('Kai-L. Example')).toMatchObject({ resolved: true, bai: 'Kai.Len.Example.1' });
      // A record indexed with the same initials is found by them directly.
      expect(await clientModule.getAuthor('Ivo-R. Meissner')).toMatchObject({ resolved: true, bai: 'Ivo.R.Meissner.1' });
    });

    // A record's own initial never stands for a typed full name: INSPIRE's
    // phrase queries cannot expand an initial, so such a record is only found
    // when the same abbreviation is typed.
    it('does not expand an initial stored in a record into a typed full name', async () => {
      serve([{ control_number: 76, name: { value: 'Example, Kai-L.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Kai.L.Example.1' }], positions: [] }]);

      await expect(clientModule.getAuthor('Kai-Len Example')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      mockFetch.mockClear();
      expect(await clientModule.getAuthor('Kai-L. Example')).toMatchObject({ resolved: true, bai: 'Kai.L.Example.1' });
    });

    // The exact forms are asked before the family name alone, so a family
    // name shared by too many records does not hide an exact match.
    it('returns an exact match even when the family name alone is cut off', async () => {
      serve([
        author(81, { name: { value: 'Common, X. Y.' }, ids: [{ schema: 'INSPIRE BAI', value: 'X.Y.Common.1' }] }),
        ...Array.from({ length: 100 }, (_, i) => author(5000 + i, {
          name: { preferred_name: 'Zed Common', value: 'Common, Zed' },
          ids: [{ schema: 'INSPIRE BAI', value: `Zed.Common.${i + 1}` }],
        })),
      ]);

      const result = await clientModule.getAuthor('X. Y. Common');

      expect(authorQueries().slice(0, 2)).toEqual(['name.value:"Common, X. Y." OR name.name_variants:"Common, X. Y." OR name.previous_names:"Common, X. Y."', 'name.value:"Y. Common, X." OR name.name_variants:"Y. Common, X." OR name.previous_names:"Y. Common, X."']);
      // The exact record has no preferred name, so the cut-off shows on the "value" form of the family name.
      expect(authorQueries().slice(2)).toEqual([
        'name.preferred_name:"X. Y. Common" OR name.previous_names:"X. Y. Common"',
        'name.preferred_name:"Y. Common X." OR name.previous_names:"Y. Common X."',
        'name.value:"X., Y. Common" OR name.name_variants:"X., Y. Common" OR name.previous_names:"X., Y. Common"',
        'name.preferred_name:"Common X. Y." OR name.previous_names:"Common X. Y."',
        'name.value:"X. Y., Common" OR name.name_variants:"X. Y., Common" OR name.previous_names:"X. Y., Common"',
        'name.value:"X. Y. Common" OR name.name_variants:"X. Y. Common" OR name.previous_names:"X. Y. Common"',
        'name.preferred_name:"Y. Common" OR name.previous_names:"Y. Common"',
        'name.value:"Y. Common" OR name.name_variants:"Y. Common" OR name.previous_names:"Y. Common"',
        'name.preferred_name:"Common" OR name.previous_names:"Common"',
        'name.value:"Common" OR name.name_variants:"Common" OR name.previous_names:"Common"',
        ...closingQueries("X. Y. Common"),
      ]);
      expect(result.candidates.map((candidate) => candidate.bai)).toEqual(['X.Y.Common.1']);
      expect(result).toMatchObject({ resolved: false, ambiguous: true });
      expect(result.note).toContain('may be incomplete');
    });

    it('asks the preferred name for a comma-typed name whose family name has several words', async () => {
      serve([
        { control_number: 51, name: { preferred_name: 'Emilio de Rosa', value: 'de Rosa, E.' }, ids: [{ schema: 'INSPIRE BAI', value: 'E.De.Rosa.1' }], positions: [] },
      ]);

      // Typed as the preferred name is written, with the family name last as the comma says.
      expect(await clientModule.getAuthor('de Rosa, Emilio')).toMatchObject({ resolved: true, bai: 'E.De.Rosa.1' });
      expect(await clientModule.getAuthor('Emilio de Rosa')).toMatchObject({ resolved: true, bai: 'E.De.Rosa.1' });
      // A comma states the family name: a typed name whose family name is not the record's does not denote it.
      await expect(clientModule.getAuthor('Emilio, de Rosa')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('does not read a comma-typed name against a preferred name written family name first', async () => {
      serve([{ control_number: 61, name: { preferred_name: 'Sato Yuki', value: 'Sato, Yuki' }, ids: [{ schema: 'INSPIRE BAI', value: 'Yui.Sato.1' }], positions: [] }]);

      // Typed without a comma, the name as the preferred name is written denotes the record.
      expect(await clientModule.getAuthor('Sato Yuki')).toMatchObject({ resolved: true, bai: 'Yui.Sato.1' });
      // Typed with a comma it states a different family name.
      await expect(clientModule.getAuthor('Yuki, Sato')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    // East Asian names are often typed family name first while INSPIRE writes the
    // preferred name given name first. Both readings are listed, so that one
    // record read family name first is not resolved over same-name records read
    // given name first.
    it('reads a name typed family name first against records whose preferred name is given first', async () => {
      const familyFirst = (control_number: number, bai: string): RecordLike => author(control_number, {
        name: { preferred_name: 'Wei Lang', value: 'Lang, Wei' },
        ids: [{ schema: 'INSPIRE BAI', value: bai }],
      });

      serve([familyFirst(130, 'Wei.Lang.1')]);
      // Read as typed, the record is resolved without a remark.
      for (const typed of ['Wei Lang', 'Lang, Wei']) {
        const asTyped = await clientModule.getAuthor(typed);
        expect(asTyped).toMatchObject({ resolved: true, bai: 'Wei.Lang.1' });
        expect(asTyped.note).toBeUndefined();
      }
      // Resolved only by reading the family name first, which the result says.
      mockFetch.mockClear();
      const familyFirstTyped = await clientModule.getAuthor('Lang Wei');
      expect(familyFirstTyped).toMatchObject({ resolved: true, bai: 'Wei.Lang.1' });
      expect(familyFirstTyped.note).toContain('read with its family name first');

      // A record that reads given name first is denoted by the same words.
      serve([
        familyFirst(131, 'Wei.Lang.1'),
        author(132, { name: { preferred_name: 'Lang Wei', value: 'Wei, Lang' }, ids: [{ schema: 'INSPIRE BAI', value: 'Lang.Wei.1' }] }),
      ]);
      for (const typed of ['Lang Wei', 'Wei Lang']) {
        const both = await clientModule.getAuthor(typed);
        expect(both.candidates.map((candidate) => candidate.bai).sort()).toEqual(['Lang.Wei.1', 'Wei.Lang.1']);
        expect(both).toMatchObject({ resolved: false, ambiguous: true });
        expect(both).not.toHaveProperty('bai');
      }

      // A compound family name typed first.
      serve([author(133, { name: { preferred_name: 'Murray Finch-Hale', value: 'Finch-Hale, Murray' }, ids: [{ schema: 'INSPIRE BAI', value: 'M.Finch.Hale.1' }] })]);
      expect(await clientModule.getAuthor('Finch-Hale Murray')).toMatchObject({ resolved: true, bai: 'M.Finch.Hale.1' });
      expect(await clientModule.getAuthor('Finch Hale Murray')).toMatchObject({ resolved: true, bai: 'M.Finch.Hale.1' });

      // Most records carry no preferred name; their own index settles the reading.
      const noPreferredName = author(160, { name: { value: 'Lang, Wei Long' }, ids: [{ schema: 'INSPIRE BAI', value: 'Wei.Long.Lang.1' }] });
      serve([noPreferredName]);
      const byIndex = await clientModule.getAuthor('Lang Wei Long');
      expect(byIndex).toMatchObject({ resolved: true, bai: 'Wei.Long.Lang.1' });
      expect(byIndex.note).toContain('read with its family name first');

      // With a record that reads given name first, both are denoted and neither is chosen.
      serve([noPreferredName, author(161, { name: { preferred_name: 'Lang Wei Long', value: 'Long, Lang Wei' }, ids: [{ schema: 'INSPIRE BAI', value: 'Lang.Wei.Long.1' }] })]);
      const both = await clientModule.getAuthor('Lang Wei Long');
      expect(both.candidates.map((candidate) => candidate.bai).sort()).toEqual(['Lang.Wei.Long.1', 'Wei.Long.Lang.1']);
      expect(both).toMatchObject({ resolved: false, ambiguous: true });
    });

    it('finds a family name of two words typed on its own', async () => {
      serve([{ control_number: 52, name: { value: 'van Kelk, Ubald' }, ids: [{ schema: 'INSPIRE BAI', value: 'U.van.Kelk.1' }], positions: [] }]);

      expect(await clientModule.getAuthor('van Kelk')).toMatchObject({ resolved: true, bai: 'U.van.Kelk.1' });
      expect(await clientModule.getAuthor('U. van Kelk')).toMatchObject({ resolved: true, bai: 'U.van.Kelk.1' });
    });

    // INSPIRE's phrase queries do not fold accents: a name typed without them
    // does not reach a record indexed with them, and the tool says so rather
    // than guessing.
    // INSPIRE's fielded phrases keep accents as written, so a record stored with
    // accents the typing lacks is reached by a query that takes any character in
    // their place; when it is the only record denoted, the name resolves.
    it('reaches a record stored with accents the typing lacks, and resolves it when it is the only one', async () => {
      serve([{ control_number: 77, name: { preferred_name: 'Mika Dénert', value: 'Dénert, Mika' }, ids: [{ schema: 'INSPIRE BAI', value: 'Mika.Denert.1' }], positions: [] }]);

      mockFetch.mockClear();
      const unaccented = await clientModule.getAuthor('Mika Denert');
      expect(authorQueries()).toContain('name.value:((M?k?) AND (D?????)) OR name.name_variants:((M?k?) AND (D?????)) OR name.previous_names:((M?k?) AND (D?????))');
      // A given name may be stored with a space or a hyphen inside: each split is asked as an exact phrase.
      expect(authorQueries()).toContain('name.preferred_name:("De nert Mika" OR "Den ert Mika" OR "Dene rt Mika") OR name.value:("Mika, De nert" OR "Mika, Den ert" OR "Mika, Dene rt") OR name.name_variants:("Mika, De nert" OR "Mika, Den ert" OR "Mika, Dene rt") OR name.previous_names:("De nert Mika" OR "Den ert Mika" OR "Dene rt Mika" OR "Mika, De nert" OR "Mika, Den ert" OR "Mika, Dene rt")');
      expect(unaccented).toMatchObject({ resolved: true, ambiguous: false, bai: 'Mika.Denert.1' });
      expect(unaccented.note).toContain('stored with accents other than those typed');
      // The record was read in full, by its record number, after it was denoted.
      expect(authorQueries().at(-1)).toBe('control_number:(77)');

      const asStored = await clientModule.getAuthor('Mika Dénert');
      expect(asStored).toMatchObject({ resolved: true, bai: 'Mika.Denert.1' });
      expect(asStored.note).toBeUndefined();

      // A record stored in ASCII is asked for in that spelling when the name is typed with accents.
      serve([{ control_number: 78, name: { preferred_name: 'Mika Denert', value: 'Denert, Mika' }, ids: [{ schema: 'INSPIRE BAI', value: 'Mika.Denert.2' }], positions: [] }]);
      mockFetch.mockClear();
      const accented = await clientModule.getAuthor('Mika Dénert');
      expect(authorQueries()).toContain('name.value:"Denert, Mika" OR name.name_variants:"Denert, Mika" OR name.previous_names:"Denert, Mika"');
      expect(accented).toMatchObject({ resolved: true, bai: 'Mika.Denert.2' });
    });

    // A name stored with accents and the same name stored without are different
    // records to INSPIRE's fielded search; both are listed, so one spelling
    // never hides the other behind a resolution.
    it('does not hide a record stored with other accents behind one that matches the typed spelling', async () => {
      const ascii = author(180, { name: { preferred_name: 'Luca Tomasi', value: 'Tomasi, Luca' }, ids: [{ schema: 'INSPIRE BAI', value: 'Luca.Tomasi.1' }] });
      const accented = author(181, { name: { preferred_name: 'Luca Tomási', value: 'Tomási, Luca' }, ids: [{ schema: 'INSPIRE BAI', value: 'Luca.Tomasi.2' }] });
      serve([ascii, accented]);
      for (const typed of ['Luca Tomasi', 'Tomasi, Luca', 'Luca Tomási']) {
        const both = await clientModule.getAuthor(typed);
        expect(both.candidates.map((candidate) => candidate.bai).sort()).toEqual(['Luca.Tomasi.1', 'Luca.Tomasi.2']);
        expect(both).toMatchObject({ resolved: false, ambiguous: true });
      }

      // Each spelling alone resolves; the accented one says that it is not spelled as typed.
      serve([ascii]);
      const alone = await clientModule.getAuthor('Luca Tomasi');
      expect(alone).toMatchObject({ resolved: true, bai: 'Luca.Tomasi.1' });
      expect(alone.note).toBeUndefined();
      serve([accented]);
      const otherSpelling = await clientModule.getAuthor('Luca Tomasi');
      expect(otherSpelling).toMatchObject({ resolved: true, bai: 'Luca.Tomasi.2' });
      expect(otherSpelling.note).toContain('stored with accents other than those typed');
    });

    // INSPIRE documents `name.name_variants` as the other spellings and splittings of
    // the name that are in use; a typed name that is one of them denotes the record.
    it('finds a record through a name variant in use', async () => {
      serve([{ control_number: 182, name: { preferred_name: 'R. Keith Ellery', value: 'Ellery, R. Keith', name_variants: ['Ellery, Richard Keith'] }, ids: [{ schema: 'INSPIRE BAI', value: 'R.K.Ellery.1' }], positions: [] }]);

      mockFetch.mockClear();
      const byVariant = await clientModule.getAuthor('Richard Keith Ellery');
      expect(authorQueries()).toContain('name.value:"Ellery, Richard Keith" OR name.name_variants:"Ellery, Richard Keith" OR name.previous_names:"Ellery, Richard Keith"');
      expect(byVariant).toMatchObject({ resolved: true, bai: 'R.K.Ellery.1' });
      expect(byVariant.note).toContain('matches a name variant in use of the record');
      // The name the record is indexed under still resolves without a remark.
      const asIndexed = await clientModule.getAuthor('R. Keith Ellery');
      expect(asIndexed).toMatchObject({ resolved: true, bai: 'R.K.Ellery.1' });
      expect(asIndexed.note).toBeUndefined();
      // A variant that carries accents is reached by the accent-insensitive query, asked of the variants too.
      serve([{ control_number: 183, name: { preferred_name: 'R. Keith Ellery', value: 'Ellery, R. Keith', name_variants: ['Ellery, Ríchard Keith'] }, ids: [{ schema: 'INSPIRE BAI', value: 'R.K.Ellery.1' }], positions: [] }]);
      mockFetch.mockClear();
      clearAllCaches();
      const accentedVariant = await clientModule.getAuthor('Richard Keith Ellery');
      expect(authorQueries()).toContain('name.value:((???h???) AND (K???h) AND (E?????)) OR name.name_variants:((???h???) AND (K???h) AND (E?????)) OR name.previous_names:((???h???) AND (K???h) AND (E?????))');
      expect(accentedVariant).toMatchObject({ resolved: true, bai: 'R.K.Ellery.1' });
      expect(accentedVariant.note).toContain('matches a name variant in use of the record');
      expect(accentedVariant.note).not.toContain('family name first');
      // The record came from the slim page and was read in full by its record number.
      expect(authorQueries().at(-1)).toBe('control_number:(183)');
    });

    // A given name written joined, with a space or with a hyphen is one name: all
    // records so spelled are denoted, and none of them is chosen over the others.
    it('denotes every record whose given name is the typed one, joined, spaced or hyphenated', async () => {
      const sameGiven = (control_number: number, indexed: string): RecordLike => author(control_number, {
        name: { preferred_name: 'Zhen-Hao Zhou', value: indexed },
        ids: [{ schema: 'INSPIRE BAI', value: `Zhen.Hao.Zhou.${control_number}` }],
      });
      serve([sameGiven(170, 'Zhou, Zhen Hao'), sameGiven(171, 'Zhou, Zhenhao'), sameGiven(172, 'Zhou, Zhen-Hao')]);

      for (const typed of ['Zhenhao Zhou', 'Zhen Hao Zhou', 'Zhen-Hao Zhou', 'Zhou Zhenhao', 'Zhou, Zhen-Hao']) {
        const all = await clientModule.getAuthor(typed);
        expect(all.candidates.map((candidate) => candidate.recid).sort(), typed).toEqual([170, 171, 172]);
        expect(all).toMatchObject({ resolved: false, ambiguous: true });
      }
      // A part of a joined given name is not the given name, and a later given name is not the first.
      serve([sameGiven(171, 'Zhou, Zhenhao')]);
      await expect(clientModule.getAuthor('Zhen Zhou')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      serve([sameGiven(170, 'Zhou, Zhen Hao')]);
      await expect(clientModule.getAuthor('Hao Zhou')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    // (b) the accents note rests on the spelling
    it('does not say that a record is stored with other accents when it is spelled as typed', async () => {
      serve([
        ...Array.from({ length: 150 }, (_, i) => ({ control_number: 9000 + i, stub: true, name: { value: 'Wang, Wei' }, ids: [{ schema: 'INSPIRE BAI', value: `Wei.Wang.Stub.${i}` }] })),
        author(175, { name: { preferred_name: 'Wei Wang', value: 'Wang, Wei' }, ids: [{ schema: 'INSPIRE BAI', value: 'Wei.Wang.1' }] }),
        author(176, { name: { preferred_name: 'Wei Wang', value: 'Wang, Wei' }, ids: [{ schema: 'INSPIRE BAI', value: 'Wei.Wang.2' }] }),
      ]);

      const result = await clientModule.getAuthor('Wei Wang');

      expect(result.candidates.map((candidate) => candidate.bai)).toEqual(['Wei.Wang.1', 'Wei.Wang.2']);
      expect(result.note ?? '').not.toContain('accents other than those typed');
      expect(result.note).toContain('cut off');
    });

    // (e) the cut-off note names the cap that was reached
    it('names the cap a cut-off search reached', async () => {
      serve([
        author(177, { name: { preferred_name: 'Ann Bax', value: 'Bax, Ann' }, ids: [{ schema: 'INSPIRE BAI', value: 'Ann.Bax.1' }] }),
        // Placeholders that the accent query reaches as well, one letter from the typed words.
        ...Array.from({ length: 1001 }, (_, i) => ({ control_number: 9500 + i, stub: true, name: { value: 'Bex, Ann' }, ids: [{ schema: 'INSPIRE BAI', value: `Ann.Bex.${i}` }] })),
      ]);

      const result = await clientModule.getAuthor('Ann Bax');
      expect(result.candidates.map((candidate) => candidate.bai)).toEqual(['Ann.Bax.1']);
      expect(result).toMatchObject({ resolved: false, ambiguous: true });
      expect(result.note).toContain('cut off after 1000 matching author records');
    });

    // (c) the documented name suffix is shown with the candidate
    it('shows the name suffix of a record', async () => {
      serve([{ control_number: 179, name: { preferred_name: 'Jon Doe', value: 'Doe, Jon', numeration: 'Jr.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Jon.Doe.2' }], positions: [] }]);

      const result = await clientModule.getAuthor('Jon Doe');
      expect(result.candidates[0]).toMatchObject({ bai: 'Jon.Doe.2', numeration: 'Jr.' });
    });

    // đ is stored as "dj" and the other accents are dropped in the second spelling.
    it('spells đ as dj and drops accents in the second spelling', async () => {
      serve([{ control_number: 79, name: { preferred_name: 'Radmila Djordjevic', value: 'Djordjevic, Radmila' }, ids: [{ schema: 'INSPIRE BAI', value: 'Radmila.Djordjevic.1' }], positions: [] }]);

      const result = await clientModule.getAuthor('Radmila Đorđević');
      expect(authorQueries()).toContain('name.value:"Djordjevic, Radmila" OR name.name_variants:"Djordjevic, Radmila" OR name.previous_names:"Djordjevic, Radmila"');
      expect(result).toMatchObject({ resolved: true, bai: 'Radmila.Djordjevic.1' });
    });

    // Capitals without periods may be joined initials, as in Chinese-authored references.
    it('reads capitals written without periods as joined initials', async () => {
      serve([
        author(140, { name: { preferred_name: 'Zhen Hao Zhou', value: 'Zhou, Z. H.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Zhen.Hao.Zhou.1' }] }),
        author(141, { name: { preferred_name: 'Zhi Hang Zhou', value: 'Zhou, Z.H.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Zhi.Hang.Zhou.1' }] }),
      ]);

      const joined = await clientModule.getAuthor('ZH Zhou');
      expect(authorQueries()).toContain('name.preferred_name:"Zhou" OR name.previous_names:"Zhou"');
      expect(joined.candidates.map((candidate) => candidate.bai).sort()).toEqual(['Zhen.Hao.Zhou.1', 'Zhi.Hang.Zhou.1']);
      expect(joined).toMatchObject({ resolved: false, ambiguous: true });
      expect(await clientModule.getAuthor('Zhi Hang Zhou')).toMatchObject({ resolved: true, bai: 'Zhi.Hang.Zhou.1' });

      // Joined capitals in the middle of the given names: a prefix query on the leading spelled name finds the record.
      serve([author(142, { name: { preferred_name: 'Alice Mary Elizabeth Smith', value: 'Smith, Alice Mary Elizabeth' }, ids: [{ schema: 'INSPIRE BAI', value: 'Alice.M.E.Smith.1' }] })]);
      mockFetch.mockClear();
      expect(await clientModule.getAuthor('Alice ME Smith')).toMatchObject({ resolved: true, bai: 'Alice.M.E.Smith.1' });
      expect(authorQueries()).toContain('name.value:"Smith, Alice" OR name.name_variants:"Smith, Alice" OR name.previous_names:"Smith, Alice"');

      // Typed family name first, an initial may stand for a given name and later ones may be left out.
      serve([author(145, { name: { preferred_name: 'John Smith', value: 'Smith, J.' }, ids: [{ schema: 'INSPIRE BAI', value: 'John.Smith.1' }] })]);
      for (const typed of ['Smith J.', 'Smith John']) {
        mockFetch.mockClear();
        expect(await clientModule.getAuthor(typed)).toMatchObject({ resolved: true, bai: 'John.Smith.1' });
      }
      expect(authorQueries()).toContain('name.preferred_name:"John Smith" OR name.previous_names:"John Smith"');

      // A record whose index spells the given names out is reached by the family name under the
      // family-name-first reading as well, when the given names are typed as initials and the
      // given-name-first reading found nothing.
      serve([author(147, { name: { preferred_name: 'Wei Lang', value: 'Lang, Wei' }, ids: [{ schema: 'INSPIRE BAI', value: 'Wei.Lang.1' }] })]);
      mockFetch.mockClear();
      const familyFirstInitial = await clientModule.getAuthor('Lang W.');
      // The whole-name reading was asked above in its preferred-name form already.
      expect(beforeClosing('Lang W.', authorQueries()).slice(-3)).toEqual(['name.value:"Lang W." OR name.name_variants:"Lang W." OR name.previous_names:"Lang W."', 'name.preferred_name:"Lang" OR name.previous_names:"Lang"', 'name.value:"Lang" OR name.name_variants:"Lang" OR name.previous_names:"Lang"']);
      expect(familyFirstInitial).toMatchObject({ resolved: true, bai: 'Wei.Lang.1' });
      expect(familyFirstInitial.note).toContain('read with its family name first');

      // A record whose index stores the initial does not hide the one that spells the given names out.
      serve([author(148, { name: { preferred_name: 'Wei Lang', value: 'Lang, Wei' }, ids: [{ schema: 'INSPIRE BAI', value: 'Wei.Lang.1' }] }), author(149, { name: { value: 'Lang, W.' }, ids: [{ schema: 'INSPIRE BAI', value: 'W.Lang.1' }] })]);
      mockFetch.mockClear();
      const asTyped = await clientModule.getAuthor('Lang W.');
      expect(authorQueries()).toContain('name.preferred_name:"Lang" OR name.previous_names:"Lang"');
      expect(asTyped.candidates.map((candidate) => candidate.bai).sort()).toEqual(['W.Lang.1', 'Wei.Lang.1']);
      expect(asTyped).toMatchObject({ resolved: false, ambiguous: true });

      // Capitals without periods typed after the family name are expanded the same way.
      serve([author(148, { name: { preferred_name: 'Zhen Hao Zhou', value: 'Zhou, Zhen Hao' }, ids: [{ schema: 'INSPIRE BAI', value: 'Zhen.Hao.Zhou.2' }] })]);
      expect(await clientModule.getAuthor('Zhou ZH')).toMatchObject({ resolved: true, bai: 'Zhen.Hao.Zhou.2' });
      expect(await clientModule.getAuthor('Zhou Z.')).toMatchObject({ resolved: true, bai: 'Zhen.Hao.Zhou.2' });

      // Two groups of capitals without periods: the readings combine both expansions.
      serve([author(146, { name: { preferred_name: 'Alice Louise Mary Elizabeth Smith', value: 'Smith, Alice Louise Mary Elizabeth' }, ids: [{ schema: 'INSPIRE BAI', value: 'Alice.L.M.E.Smith.1' }] })]);
      expect(await clientModule.getAuthor('AL ME Smith')).toMatchObject({ resolved: true, bai: 'Alice.L.M.E.Smith.1' });
      expect(await clientModule.getAuthor('A. L. M. E. Smith')).toMatchObject({ resolved: true, bai: 'Alice.L.M.E.Smith.1' });

      // Capitals with accents, and a dotted capital I, are folded letter by letter.
      serve([
        author(143, { name: { preferred_name: 'Edouard Louis Dupont', value: 'Dupont, Edouard Louis' }, ids: [{ schema: 'INSPIRE BAI', value: 'Edouard.L.Dupont.1' }] }),
        author(144, { name: { preferred_name: 'Ibrahim Ali Yilmaz', value: 'Yilmaz, Ibrahim Ali' }, ids: [{ schema: 'INSPIRE BAI', value: 'Ibrahim.A.Yilmaz.1' }] }),
      ]);
      expect(await clientModule.getAuthor('ÉL Dupont')).toMatchObject({ resolved: true, bai: 'Edouard.L.Dupont.1' });
      expect(await clientModule.getAuthor('İA Yilmaz')).toMatchObject({ resolved: true, bai: 'Ibrahim.A.Yilmaz.1' });
    });

    // The family name may be written with a hyphen in the preferred name and
    // with a space in the typed name, or the other way round.
    it('matches a compound family name across a hyphen or a space between the typed name and the preferred name', async () => {
      serve([
        author(150, { name: { preferred_name: 'Jose Martin-Rueda', value: 'Martin-Rueda Garcia, Jose' }, ids: [{ schema: 'INSPIRE BAI', value: 'Jose.Martin.Rueda.1' }] }),
      ]);
      for (const typed of ['Jose Martin Rueda', 'Martin Rueda, Jose']) {
        expect(await clientModule.getAuthor(typed)).toMatchObject({ resolved: true, bai: 'Jose.Martin.Rueda.1' });
      }

      serve([author(151, { name: { preferred_name: 'Kai-Len Finch-Hale', value: 'Finch-Hale, Kailen' }, ids: [{ schema: 'INSPIRE BAI', value: 'Kai.Len.Finch.Hale.1' }] })]);
      for (const typed of ['Kai Len Finch Hale', 'Finch Hale, Kai Len']) {
        expect(await clientModule.getAuthor(typed)).toMatchObject({ resolved: true, bai: 'Kai.Len.Finch.Hale.1' });
      }

      serve([author(152, { name: { preferred_name: 'Jose Martin Rueda', value: 'Martin Rueda Garcia, Jose' }, ids: [{ schema: 'INSPIRE BAI', value: 'Jose.M.Rueda.1' }] })]);
      expect(await clientModule.getAuthor('Jose Martin-Rueda')).toMatchObject({ resolved: true, bai: 'Jose.M.Rueda.1' });
    });

    // A lowercase letter without a period is a word, not an initial.
    it('does not let a lowercase letter without a period stand for a given name', async () => {
      serve([author(153, { name: { preferred_name: 'Pena Yolanda Pena', value: 'Pena, Pena Yolanda' }, ids: [{ schema: 'INSPIRE BAI', value: 'Pena.Yolanda.Pena.1' }] })]);

      await expect(clientModule.getAuthor('Pena y Pena')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await clientModule.getAuthor('Pena Y. Pena')).toMatchObject({ resolved: true, bai: 'Pena.Yolanda.Pena.1' });
    });

    // A compound family name typed with a space is the record's compound
    // family name, INSPIRE reading a hyphen as a word boundary; a comma states
    // the family name, which then has to be the record's exactly.
    it('reads a compound family name typed with a space, and honours the comma', async () => {
      serve([
        { control_number: 91, name: { preferred_name: 'Lena Finch-Hale', value: 'Finch-Hale, Lena' }, ids: [{ schema: 'INSPIRE BAI', value: 'L.Finch.Hale.1' }], positions: [] },
        { control_number: 92, name: { preferred_name: 'John David Smith', value: 'Smith, John David' }, ids: [{ schema: 'INSPIRE BAI', value: 'John.D.Smith.1' }], positions: [] },
      ]);

      expect(await clientModule.getAuthor('Lena Finch-Hale')).toMatchObject({ resolved: true, bai: 'L.Finch.Hale.1' });
      expect(await clientModule.getAuthor('Lena Finch Hale')).toMatchObject({ resolved: true, bai: 'L.Finch.Hale.1' });
      // The comma calls "Hale" the family name, which is not the record's.
      await expect(clientModule.getAuthor('Hale, Lena Finch')).rejects.toMatchObject({ code: 'NOT_FOUND' });

      // A typed compound "David-Smith" is one word and is not the record's family name "Smith".
      await expect(clientModule.getAuthor('John David-Smith')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(clientModule.getAuthor('David-Smith, John')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(clientModule.getAuthor('David Smith, John')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await clientModule.getAuthor('John David Smith')).toMatchObject({ resolved: true, bai: 'John.D.Smith.1' });
      expect(await clientModule.getAuthor('John Smith')).toMatchObject({ resolved: true, bai: 'John.D.Smith.1' });
    });

    it('does not search by a family name shared by too many records once the first given name is spelled out', async () => {
      serve([
        author(93, { name: { preferred_name: 'Korbin Gideon Warlow', value: 'Warlow, Korbin Gideon' }, ids: [{ schema: 'INSPIRE BAI', value: 'Korbin.G.Warlow.1' }] }),
        ...Array.from({ length: 100 }, (_, i) => author(6000 + i, {
          name: { preferred_name: 'Zed Warlow', value: 'Warlow, Zed' },
          ids: [{ schema: 'INSPIRE BAI', value: `Zed.Warlow.${i + 1}` }],
        })),
      ]);

      const result = await clientModule.getAuthor('Korbin G. Warlow');

      expect(authorQueries().filter((query) => query === 'name.value:"Warlow" OR name.name_variants:"Warlow" OR name.previous_names:"Warlow"' || query === 'name.preferred_name:"Warlow" OR name.previous_names:"Warlow"')).toHaveLength(0);
      expect(result).toMatchObject({ resolved: true, ambiguous: false, bai: 'Korbin.G.Warlow.1' });
    });

    // With an initial in the given names every reading of the family name is
    // searched, longest first, until one is cut off: a common shorter surname
    // may still hold another person denoted by the typed words.
    it('asks for a family name of several words before its last word alone, and stops when a shorter reading is cut off', async () => {
      serve([
        author(94, { name: { value: 'de la Cruz, Dana' }, ids: [{ schema: 'INSPIRE BAI', value: 'Dana.de.la.Cruz.1' }] }),
        ...Array.from({ length: 100 }, (_, i) => author(7000 + i, {
          name: { value: 'Cruz, Zed' },
          ids: [{ schema: 'INSPIRE BAI', value: `Zed.Cruz.${i + 1}` }],
        })),
      ]);

      const result = await clientModule.getAuthor('D. de la Cruz');

      const queries = authorQueries();
      expect(queries.indexOf('name.value:"de la Cruz" OR name.name_variants:"de la Cruz" OR name.previous_names:"de la Cruz"')).toBeLessThan(queries.indexOf('name.preferred_name:"Cruz" OR name.previous_names:"Cruz"'));
      // "Cruz" exceeds the record cap, so the candidate is reported without claiming unique resolution.
      expect(result.candidates.map((candidate) => candidate.bai)).toEqual(['Dana.de.la.Cruz.1']);
      expect(result).toMatchObject({ resolved: false, ambiguous: true });
    });

    it('does not skip a shorter family reading just because the preceding word resembles a particle', async () => {
      serve([
        author(940, { name: { preferred_name: 'Cong Van Nguyen', value: 'Nguyen, Cong Van' }, ids: [{ schema: 'INSPIRE BAI', value: 'Cong.Van.Nguyen.1' }] }),
      ]);

      const result = await clientModule.getAuthor('C. Van Nguyen');

      expect(authorQueries()).toContain('name.value:"Nguyen" OR name.name_variants:"Nguyen" OR name.previous_names:"Nguyen"');
      expect(result).toMatchObject({ resolved: true, ambiguous: false, bai: 'Cong.Van.Nguyen.1' });
    });

    it('uses only the contiguous leading spelled given names in prefix queries', async () => {
      serve([author(95, { name: { value: 'de Rosa, Dana Jordan' }, ids: [{ schema: 'INSPIRE BAI', value: 'Dana.J.de.Rosa.1' }] })]);

      // Found by the "Last, First" query of the reading that starts the family name at "de";
      // each split only forms a prefix query from the contiguous spelled names before its first initial.
      const result = await clientModule.getAuthor('Dana J. de Rosa');

      expect(authorQueries()).toEqual([
        'name.value:"Rosa, Dana J. de" OR name.name_variants:"Rosa, Dana J. de" OR name.previous_names:"Rosa, Dana J. de"',
        'name.value:"de Rosa, Dana J." OR name.name_variants:"de Rosa, Dana J." OR name.previous_names:"de Rosa, Dana J."',
        'name.value:"J. de Rosa, Dana" OR name.name_variants:"J. de Rosa, Dana" OR name.previous_names:"J. de Rosa, Dana"',
        'name.preferred_name:"Dana J. de Rosa" OR name.previous_names:"Dana J. de Rosa"',
        'name.value:"Rosa, Dana" OR name.name_variants:"Rosa, Dana" OR name.previous_names:"Rosa, Dana"',
        'name.value:"de Rosa, Dana" OR name.name_variants:"de Rosa, Dana" OR name.previous_names:"de Rosa, Dana"',
        'name.preferred_name:"J. de Rosa Dana" OR name.previous_names:"J. de Rosa Dana"',
        'name.value:"Dana, J. de Rosa" OR name.name_variants:"Dana, J. de Rosa" OR name.previous_names:"Dana, J. de Rosa"',
        'name.preferred_name:"de Rosa Dana J." OR name.previous_names:"de Rosa Dana J."',
        'name.value:"Dana J., de Rosa" OR name.name_variants:"Dana J., de Rosa" OR name.previous_names:"Dana J., de Rosa"',
        'name.preferred_name:"Rosa Dana J. de" OR name.previous_names:"Rosa Dana J. de"',
        'name.value:"Dana J. de, Rosa" OR name.name_variants:"Dana J. de, Rosa" OR name.previous_names:"Dana J. de, Rosa"',
        'name.value:"Dana J. de Rosa" OR name.name_variants:"Dana J. de Rosa" OR name.previous_names:"Dana J. de Rosa"',
        ...closingQueries("Dana J. de Rosa"),
      ]);
      expect(result).toMatchObject({ resolved: true, ambiguous: false, bai: 'Dana.J.de.Rosa.1' });

      mockFetch.mockClear();
      serve([author(950, { name: { value: 'Doe, John Michael Robert' }, ids: [{ schema: 'INSPIRE BAI', value: 'John.M.R.Doe.1' }] })]);
      const middleSkipped = await clientModule.getAuthor('John M. Robert Doe');
      expect(authorQueries()).toContain('name.value:"Doe, John" OR name.name_variants:"Doe, John" OR name.previous_names:"Doe, John"');
      expect(authorQueries()).not.toContain('name.value:"Doe, John Robert" OR name.name_variants:"Doe, John Robert" OR name.previous_names:"Doe, John Robert"');
      expect(middleSkipped).toMatchObject({ resolved: true, bai: 'John.M.R.Doe.1' });

      mockFetch.mockClear();
      serve([author(951, { name: { value: 'Ellery, Richard Keith' }, ids: [{ schema: 'INSPIRE BAI', value: 'R.K.Ellery.1' }] })]);
      const leadingInitial = await clientModule.getAuthor('R. Keith Ellery');
      // No dropped-initial exact query ("Ellery, Keith" or "Keith Ellery" before the whole-name query);
      // "Keith Ellery" appears later only as the two-word family reading, and as the preferred name of a
      // record whose family name was typed first.
      expect(authorQueries().slice(0, 8)).toEqual([
        'name.value:"Ellery, R. Keith" OR name.name_variants:"Ellery, R. Keith" OR name.previous_names:"Ellery, R. Keith"',
        'name.value:"Keith Ellery, R." OR name.name_variants:"Keith Ellery, R." OR name.previous_names:"Keith Ellery, R."',
        'name.preferred_name:"R. Keith Ellery" OR name.previous_names:"R. Keith Ellery"',
        'name.preferred_name:"Keith Ellery R." OR name.previous_names:"Keith Ellery R."',
        'name.value:"R., Keith Ellery" OR name.name_variants:"R., Keith Ellery" OR name.previous_names:"R., Keith Ellery"',
        'name.preferred_name:"Ellery R. Keith" OR name.previous_names:"Ellery R. Keith"',
        'name.value:"R. Keith, Ellery" OR name.name_variants:"R. Keith, Ellery" OR name.previous_names:"R. Keith, Ellery"',
        'name.value:"R. Keith Ellery" OR name.name_variants:"R. Keith Ellery" OR name.previous_names:"R. Keith Ellery"',
      ]);
      expect(authorQueries()).not.toContain('name.value:"Ellery, Keith" OR name.name_variants:"Ellery, Keith" OR name.previous_names:"Ellery, Keith"');
      expect(leadingInitial).toMatchObject({ resolved: true, bai: 'R.K.Ellery.1' });
    });

    it('does not search the family name alone when a hyphenated first given name starts with a spelled part', async () => {
      serve([
        author(952, { name: { preferred_name: 'Kai-Len Darrow', value: 'Darrow, Kai-Len' }, ids: [{ schema: 'INSPIRE BAI', value: 'Kai.Len.Darrow.1' }] }),
        ...Array.from({ length: 105 }, (_, i) => author(7500 + i, {
          name: { preferred_name: `Zed${i} Darrow`, value: `Darrow, Zed${i}` },
          ids: [{ schema: 'INSPIRE BAI', value: `Zed.Darrow.${i + 1}` }],
        })),
      ]);

      const result = await clientModule.getAuthor('Kai-L. Darrow');

      expect(authorQueries()).toContain('name.value:"Darrow, Kai" OR name.name_variants:"Darrow, Kai" OR name.previous_names:"Darrow, Kai"');
      expect(authorQueries()).not.toContain('name.value:"Darrow" OR name.name_variants:"Darrow" OR name.previous_names:"Darrow"');
      expect(authorQueries()).not.toContain('name.preferred_name:"Darrow" OR name.previous_names:"Darrow"');
      expect(result).toMatchObject({ resolved: true, ambiguous: false, bai: 'Kai.Len.Darrow.1' });

      mockFetch.mockClear();
      const abbreviatedFirst = await clientModule.getAuthor('K.-L. Darrow');
      expect(authorQueries()).toContain('name.preferred_name:"Darrow" OR name.previous_names:"Darrow"');
      expect(abbreviatedFirst).toMatchObject({ resolved: false, ambiguous: true });
    });

    // The queries on "Last, First" precede the one on the preferred name, so a
    // flood of records whose preferred names merely end in the typed words
    // does not hide the record behind it.
    it('asks for "Last, First" before the preferred name', async () => {
      serve([
        author(96, { name: { value: 'Smith, Claire' }, ids: [{ schema: 'INSPIRE BAI', value: 'Claire.Smith.1' }] }),
        ...Array.from({ length: 105 }, (_, i) => author(8000 + i, {
          name: { preferred_name: `Anne-Claire Smith`, value: 'Smith, Anne-Claire' },
          ids: [{ schema: 'INSPIRE BAI', value: `Anne.Claire.Smith.${i + 1}` }],
        })),
      ]);

      const result = await clientModule.getAuthor('Claire Smith');

      expect(authorQueries().slice(0, 2)).toEqual(['name.value:"Smith, Claire" OR name.name_variants:"Smith, Claire" OR name.previous_names:"Smith, Claire"', 'name.preferred_name:"Claire Smith" OR name.previous_names:"Claire Smith"']);
      // The exact record is found, and the cut-off preferred-name search leaves the name unresolved.
      expect(result.candidates.map((candidate) => candidate.bai)).toEqual(['Claire.Smith.1']);
      expect(result).toMatchObject({ resolved: false, ambiguous: true });
    });

    // A suffix after the surname and a preferred name spelled out where the
    // index abbreviates are both read correctly.
    it('reads past a name suffix and a preferred name that spells out abbreviated given names', async () => {
      serve([
        { control_number: 97, name: { preferred_name: 'Sol James Gale Jr.', value: 'Gale, Sol James, Jr.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Sol.J.Gale.1' }], positions: [] },
        { control_number: 98, name: { preferred_name: 'Dana Jordan Grayson', value: 'Grayson, D. J.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Dana.J.Grayson.1' }], positions: [] },
      ]);

      expect(await clientModule.getAuthor('Sol James Gale Jr.')).toMatchObject({ resolved: true, bai: 'Sol.J.Gale.1' });
      expect(await clientModule.getAuthor('Sol James Gale')).toMatchObject({ resolved: true, bai: 'Sol.J.Gale.1' });
      expect(await clientModule.getAuthor('Dana Jordan Grayson')).toMatchObject({ resolved: true, bai: 'Dana.J.Grayson.1' });
    });

    it('asks for the other spelling of a transliterated letter', async () => {
      serve([{ control_number: 99, name: { preferred_name: 'Ivo-R. Meissner', value: 'Meissner, Ivo-R.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Ivo.R.Meissner.1' }], positions: [] }]);

      const result = await clientModule.getAuthor('Ivo-R. Meißner');

      expect(authorQueries()).toContain('name.preferred_name:"Ivo-R. Meissner" OR name.previous_names:"Ivo-R. Meissner"');
      expect(result).toMatchObject({ resolved: true, bai: 'Ivo.R.Meissner.1' });
    });

    // An index may join the parts of a hyphenated given name into one word; the
    // preferred name keeps the hyphen. Typed as the preferred name, with the
    // hyphen or a space, the record is denoted; with a part abbreviated it is
    // not that name, and the family name is not searched for a spelled-out
    // first given name.
    it('reads a hyphenated given name typed with a space against the preferred name', async () => {
      serve([{ control_number: 119, name: { preferred_name: 'Kai-Len Darrow', value: 'Darrow, Kailen' }, ids: [{ schema: 'INSPIRE BAI', value: 'Kai.Len.Darrow.1' }], positions: [] }]);

      expect(await clientModule.getAuthor('Kai-Len Darrow')).toMatchObject({ resolved: true, bai: 'Kai.Len.Darrow.1' });
      expect(await clientModule.getAuthor('Kai Len Darrow')).toMatchObject({ resolved: true, bai: 'Kai.Len.Darrow.1' });
      expect(await clientModule.getAuthor('Kailen Darrow')).toMatchObject({ resolved: true, bai: 'Kai.Len.Darrow.1' });
      // Typed family name first: no query on the typed order reaches a joined index, so the preferred
      // name of a record whose family name was typed first is asked for as well.
      mockFetch.mockClear();
      const familyFirst = await clientModule.getAuthor('Darrow Kai-Len');
      expect(authorQueries()).toContain('name.preferred_name:"Kai-Len Darrow" OR name.previous_names:"Kai-Len Darrow"');
      expect(familyFirst).toMatchObject({ resolved: true, bai: 'Kai.Len.Darrow.1' });
      expect(familyFirst.note).toContain('read with its family name first');
      expect(await clientModule.getAuthor('Darrow Kai Len')).toMatchObject({ resolved: true, bai: 'Kai.Len.Darrow.1' });
      await expect(clientModule.getAuthor('Kai-L. Darrow')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(clientModule.getAuthor('Kai Darrow')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(clientModule.getAuthor('Len Darrow')).rejects.toMatchObject({ code: 'NOT_FOUND' });

      // The family name in the typed words must be whole words in the place the preferred name gives it.
      serve([{ control_number: 120, name: { preferred_name: 'Jose Martin-Rueda', value: 'Rueda, Jose Martin' }, ids: [{ schema: 'INSPIRE BAI', value: 'Jose.Martin.Rueda.1' }], positions: [] }]);
      expect(await clientModule.getAuthor('Jose Martin Rueda')).toMatchObject({ resolved: true, bai: 'Jose.Martin.Rueda.1' });
      // A comma states the family name, which is "Rueda" alone in the index.
      await expect(clientModule.getAuthor('Martin Rueda, Jose')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await clientModule.getAuthor('Rueda, Jose Martin')).toMatchObject({ resolved: true, bai: 'Jose.Martin.Rueda.1' });
      // By the index, a later given name may be left out.
      expect(await clientModule.getAuthor('Jose Rueda')).toMatchObject({ resolved: true, bai: 'Jose.Martin.Rueda.1' });
    });

    it('does not take a lowercase conjunction for an initial', async () => {
      serve([{ control_number: 100, name: { value: 'Pena y Pena, Selma' }, ids: [{ schema: 'INSPIRE BAI', value: 'Selma.Pena.y.Pena.1' }], positions: [] }]);

      expect(await clientModule.getAuthor('Pena y Pena')).toMatchObject({ resolved: true, bai: 'Selma.Pena.y.Pena.1' });
      expect(await clientModule.getAuthor('Selma Pena y Pena')).toMatchObject({ resolved: true, bai: 'Selma.Pena.y.Pena.1' });
    });

    // A typed initial can be a middle initial of one record and the first
    // initial of another; every reading of the family name is searched until
    // one is cut off, so a common family name is never resolved on the
    // strength of the first reading alone.
    it('does not resolve on the first reading of a family name when a shorter one is cut off', async () => {
      serve([
        author(111, { name: { preferred_name: 'Peter D. Grayson', value: 'Grayson, Peter D.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Peter.D.Grayson.1' }] }),
        ...Array.from({ length: 100 }, (_, i) => author(9000 + i, {
          name: { preferred_name: 'Zed Grayson', value: 'Grayson, Zed' },
          ids: [{ schema: 'INSPIRE BAI', value: `Zed.Grayson.${i + 1}` }],
        })),
      ]);

      const result = await clientModule.getAuthor('P. D. Grayson');

      // The reading "D. Grayson" is asked first and matched by the record whose middle initial is D.;
      // the reading "Grayson" is cut off, so no author is chosen.
      expect(beforeClosing('P. D. Grayson', authorQueries()).slice(-2)).toEqual(['name.value:"D. Grayson" OR name.name_variants:"D. Grayson" OR name.previous_names:"D. Grayson"', 'name.preferred_name:"Grayson" OR name.previous_names:"Grayson"']);
      expect(result).toMatchObject({ resolved: false, ambiguous: true });
      expect(result).not.toHaveProperty('bai');
      expect(result.candidates.map((candidate) => candidate.bai)).toEqual(['Peter.D.Grayson.1']);
      expect(result.note).toContain('may be incomplete');
    });

    it('lists every bearer when the family name reads two ways', async () => {
      serve([
        { control_number: 112, name: { preferred_name: 'Javier Martin-Rueda', value: 'Martin-Rueda, Javier' }, ids: [{ schema: 'INSPIRE BAI', value: 'Javier.Martin.Rueda.1' }], positions: [] },
        { control_number: 113, name: { preferred_name: 'Jose Martin Rueda', value: 'Rueda, Jose Martin' }, ids: [{ schema: 'INSPIRE BAI', value: 'Jose.Martin.Rueda.1' }], positions: [] },
      ]);

      const result = await clientModule.getAuthor('J. Martin Rueda');

      expect(result.candidates.map((candidate) => candidate.bai).sort()).toEqual(['Javier.Martin.Rueda.1', 'Jose.Martin.Rueda.1']);
      expect(result).toMatchObject({ resolved: false, ambiguous: true });
    });

    // INSPIRE keeps a name suffix in a field of its own; typed with the name
    // in any of the usual ways, it is left out of the queries and the matching.
    it('leaves a name suffix out of the queries', async () => {
      serve([
        { control_number: 114, name: { preferred_name: 'Sol James Gale', value: 'Gale, Sol James' }, ids: [{ schema: 'INSPIRE BAI', value: 'Sol.J.Gale.1' }], positions: [] },
        { control_number: 115, name: { preferred_name: 'Sol James Gale, Jr.', value: 'Gale, S. J., Jr.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Sol.J.Gale.2' }], positions: [] },
      ]);

      mockFetch.mockClear();
      const typed = await clientModule.getAuthor('Sol James Gale Jr.');
      expect(authorQueries().some((query) => /Jr/.test(query))).toBe(false);
      expect(typed.candidates.map((candidate) => candidate.bai).sort()).toEqual(['Sol.J.Gale.1', 'Sol.J.Gale.2']);
      expect(typed).toMatchObject({ resolved: false, ambiguous: true });

      mockFetch.mockClear();
      const indexed = await clientModule.getAuthor('Gale, Sol James, Jr.');
      expect(authorQueries().some((query) => /Jr/.test(query))).toBe(false);
      expect(indexed.candidates.map((candidate) => candidate.bai).sort()).toEqual(['Sol.J.Gale.1', 'Sol.J.Gale.2']);

      mockFetch.mockClear();
      const commaNoSecond = await clientModule.getAuthor('Gale, Sol James Jr.');
      expect(authorQueries().some((query) => /Jr/.test(query))).toBe(false);
      expect(commaNoSecond.candidates.map((candidate) => candidate.bai).sort()).toEqual(['Sol.J.Gale.1', 'Sol.J.Gale.2']);

      mockFetch.mockClear();
      const commaBeforeSuffix = await clientModule.getAuthor('Sol James Gale, Jr.');
      expect(authorQueries().some((query) => /Jr/.test(query))).toBe(false);
      expect(commaBeforeSuffix.candidates.map((candidate) => candidate.bai).sort()).toEqual(['Sol.J.Gale.1', 'Sol.J.Gale.2']);
    });

    it('preserves the surname "Ii" while stripping uppercase Roman-numeral suffixes', async () => {
      serve([
        { control_number: 1140, name: { preferred_name: 'Taro Ii', value: 'Ii, Taro' }, ids: [{ schema: 'INSPIRE BAI', value: 'Taro.Ii.1' }], positions: [] },
        { control_number: 1141, name: { preferred_name: 'John Smith II', value: 'Smith, John II' }, ids: [{ schema: 'INSPIRE BAI', value: 'John.Smith.2' }], positions: [] },
      ]);

      expect(await clientModule.getAuthor('Taro Ii')).toMatchObject({ resolved: true, bai: 'Taro.Ii.1' });
      expect(await clientModule.getAuthor('Ii, Taro')).toMatchObject({ resolved: true, bai: 'Taro.Ii.1' });
      for (const typed of ['John Smith II', 'Smith, John II', 'John Smith I', 'John Smith VIII', 'John Smith Jr', 'Smith, John Jr.', 'John Smith, Jr.', 'John Smith, Jr']) {
        expect(await clientModule.getAuthor(typed), typed).toMatchObject({ resolved: true, bai: 'John.Smith.2' });
      }
      // A Roman numeral written with a period is an initial, not a suffix.
      // A Roman numeral written with a period is an initial and stays part of the given names:
      // typed, it tells the record apart from the one whose suffix was dropped.
      const withInitial = author(159, { name: { preferred_name: 'John I. Smith', value: 'Smith, John I.' }, ids: [{ schema: 'INSPIRE BAI', value: 'John.I.Smith.1' }] });
      const withSuffix = author(1141, { name: { preferred_name: 'John Smith II', value: 'Smith, John II' }, ids: [{ schema: 'INSPIRE BAI', value: 'John.Smith.2' }] });
      serve([withInitial, withSuffix]);
      expect(await clientModule.getAuthor('John I. Smith')).toMatchObject({ resolved: true, bai: 'John.I.Smith.1' });
      expect(await clientModule.getAuthor('Smith, John I.')).toMatchObject({ resolved: true, bai: 'John.I.Smith.1' });
      // With the later given name left out, both records are denoted.
      const both = await clientModule.getAuthor('John Smith');
      expect(both.candidates.map((candidate) => candidate.bai).sort()).toEqual(['John.I.Smith.1', 'John.Smith.2']);
      expect(both).toMatchObject({ resolved: false, ambiguous: true });
    });

    it('reads a record that publishes under the first of two family names in its index, without letting a comma cross a compound surname', async () => {
      serve([
        { control_number: 116, name: { preferred_name: "Nolan d'Arcy", value: "d'Arcy Reeve, Nolan" }, ids: [{ schema: 'INSPIRE BAI', value: 'Nolan.d.Arcy.1' }], positions: [] },
        { control_number: 1160, name: { preferred_name: 'Jose Martin Rueda', value: 'Martin Rueda, Jose' }, ids: [{ schema: 'INSPIRE BAI', value: 'Jose.Martin.Rueda.9' }], positions: [] },
      ]);

      expect(await clientModule.getAuthor("Nolan d'Arcy")).toMatchObject({ resolved: true, bai: 'Nolan.d.Arcy.1' });
      expect(await clientModule.getAuthor("d'Arcy, Nolan")).toMatchObject({ resolved: true, bai: 'Nolan.d.Arcy.1' });
      expect(await clientModule.getAuthor('Martin Rueda, Jose')).toMatchObject({ resolved: true, bai: 'Jose.Martin.Rueda.9' });
      await expect(clientModule.getAuthor('Rueda, Jose Martin')).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Author not found' });
      // The preferred name is not denoted with a given name left out.
      await expect(clientModule.getAuthor('Jose Rueda')).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Author not found' });
    });

    it('keeps the number of queries bounded for a very long name', async () => {
      serve([]);
      const wordsOf = Array.from({ length: 40 }, (_, i) => `Word${i}`).join(' ');

      await expect(clientModule.getAuthor(`A. ${wordsOf}`)).rejects.toMatchObject({ code: 'NOT_FOUND' });

      expect(authorQueries().length).toBeGreaterThan(1);
      // One lookup never sends more author-search requests than this, whatever the number of typed words.
      expect(authorQueries().length).toBeLessThanOrEqual(24);
    });

    it('asks for the other spelling of transliterated letters in every form, upper case included', async () => {
      serve([{ control_number: 117, name: { preferred_name: 'Lucjan Bilinski', value: 'Bilinski, Lucjan' }, ids: [{ schema: 'INSPIRE BAI', value: 'Lucjan.Bilinski.1' }], positions: [] }]);

      mockFetch.mockClear();
      await clientModule.getAuthor('Łucjan Bilinski');
      expect(authorQueries()).toContain('name.value:"Bilinski, Lucjan" OR name.name_variants:"Bilinski, Lucjan" OR name.previous_names:"Bilinski, Lucjan"');
      expect(authorQueries()).toContain('name.preferred_name:"Lucjan Bilinski" OR name.previous_names:"Lucjan Bilinski"');

      mockFetch.mockClear();
      await clientModule.getAuthor('Bilinski');
      expect(authorQueries()).toEqual(['name.preferred_name:"Bilinski" OR name.previous_names:"Bilinski"', 'name.value:"Bilinski" OR name.name_variants:"Bilinski" OR name.previous_names:"Bilinski"',
        ...closingQueries("Bilinski"),
      ]);
    });

    // Placeholder records answer to many "Last, First" queries and may fill
    // the first hundred hits; the preferred-name query is still asked.
    // INSPIRE indexes some letters in their ASCII spelling only; the dotless i
    // has no Unicode decomposition, so it is folded like ß or ø.
    it('equates the dotless i with its ASCII spelling', async () => {
      serve([
        author(134, { name: { preferred_name: 'Kaya Yılmaz', value: 'Yilmaz, Kaya' }, ids: [{ schema: 'INSPIRE BAI', value: 'Kaya.Yilmaz.1' }] }),
        author(135, { name: { value: 'Yılmaz, Zed' }, ids: [{ schema: 'INSPIRE BAI', value: 'Zed.Yilmaz.1' }] }),
      ]);

      // The record's own preferred name, typed as written.
      expect(await clientModule.getAuthor('Kaya Yılmaz')).toMatchObject({ resolved: true, bai: 'Kaya.Yilmaz.1' });
      expect(await clientModule.getAuthor('Yılmaz, Kaya')).toMatchObject({ resolved: true, bai: 'Kaya.Yilmaz.1' });

      mockFetch.mockClear();
      const family = await clientModule.getAuthor('Yılmaz');
      expect(authorQueries()).toContain('name.value:"Yilmaz" OR name.name_variants:"Yilmaz" OR name.previous_names:"Yilmaz"');
      expect(family.candidates.map((candidate) => candidate.bai).sort()).toEqual(['Kaya.Yilmaz.1', 'Zed.Yilmaz.1']);
    });

    it('still asks the preferred name when placeholder records cut off the "Last, First" query', async () => {
      serve([
        // The placeholders answer to the same "Last, First" phrase and come first.
        ...Array.from({ length: 120 }, (_, i) => ({ control_number: 9500 + i, stub: true, name: { value: 'Zelic, Jon' }, ids: [{ schema: 'INSPIRE BAI', value: `Jon.Zelic.${i + 1}` }] })),
        author(118, { name: { preferred_name: 'Jon Zelic', value: 'Zelic, Jon' }, ids: [{ schema: 'INSPIRE BAI', value: 'Jon.Zelic.1' }] }),
      ]);

      const result = await clientModule.getAuthor('Jon Zelic');

      expect(result.candidates.map((candidate) => candidate.bai)).toEqual(['Jon.Zelic.1']);
      expect(result).toMatchObject({ resolved: false, ambiguous: true });
    });

    // A bare family name can denote a hundred records, each with its affiliation
    // history: the list is bounded and says how many records it leaves out.
    it('lists at most twenty candidates of a name carried by many authors', async () => {
      serve(commonBearers(30).slice(1));

      const result = await clientModule.getAuthor('Common');

      expect(result.candidates).toHaveLength(20);
      expect(result.omitted_candidates).toBe(10);
      expect(result).toMatchObject({ resolved: false, ambiguous: true });
      expect(result.note).toContain('30 INSPIRE authors are denoted; the first 20 are listed.');
    });

    it('says so when nothing was found before the record cap', async () => {
      serve(commonBearers(101).slice(1));

      await expect(clientModule.getAuthor('B. Common')).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: expect.stringContaining('among the first 100 matching author records'),
        data: { identifier: 'B. Common', truncated: true },
      });
    });

    it('skips bare single-term wildcard queries for abbreviated names and bare surnames', async () => {
      serve([
        author(201, { name: { preferred_name: 'Evan Halden', value: 'Halden, Evan' }, ids: [{ schema: 'INSPIRE BAI', value: 'Evan.Halden.1' }] }),
        ...Array.from({ length: 1005 }, (_, i) => ({
          control_number: 8000 + i,
          stub: true,
          name: { value: `Haldun, Stub${i}` },
          ids: [{ schema: 'INSPIRE BAI', value: `Stub.Haldun.${i}` }],
        })),
      ]);

      mockFetch.mockClear();
      const result = await clientModule.getAuthor('Halden, E.');
      expect(result).toMatchObject({ resolved: true, ambiguous: false, bai: 'Evan.Halden.1' });
      expect(authorQueries().some((q) => q.includes('?'))).toBe(false);
      // With a comma the family name is fixed and never split into two words.
      expect(authorQueries().some((q) => q.includes('Ha lden'))).toBe(false);

      mockFetch.mockClear();
      await clientModule.getAuthor('Halden');
      expect(authorQueries().some((q) => q.includes('?'))).toBe(false);
    });

    it('does not match two consecutive initials against one given name or a two-letter name against two initials', async () => {
      serve([
        author(202, { name: { preferred_name: 'Martin Halden', value: 'Halden, Martin' }, ids: [{ schema: 'INSPIRE BAI', value: 'Martin.Halden.1' }] }),
        author(203, { name: { value: 'Zhou, Y. U.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Y.U.Zhou.1' }] }),
      ]);

      await expect(clientModule.getAuthor('M. A. Halden')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(clientModule.getAuthor('Yu Zhou')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      // Two initials still match a record with two initials.
      expect(await clientModule.getAuthor('Y. U. Zhou')).toMatchObject({ resolved: true, bai: 'Y.U.Zhou.1' });
    });

    it('reaches an index-only joined given name from hyphenated, spaced, and family-first inputs, and keeps multi-word comma surnames intact', async () => {
      serve([
        { control_number: 204, name: { value: 'Park, Junho' }, ids: [{ schema: 'INSPIRE BAI', value: 'Junho.Park.1' }], positions: [] },
        { control_number: 205, name: { value: 'de la Cruz, Jun-Ho' }, ids: [{ schema: 'INSPIRE BAI', value: 'Jun.Ho.de.la.Cruz.1' }], positions: [] },
        { control_number: 206, name: { value: 'Vance, Jeanpierre' }, ids: [{ schema: 'INSPIRE BAI', value: 'Jeanpierre.Vance.1' }], positions: [] },
      ]);

      for (const typed of ['Jun-Ho Park', 'Jun Ho Park', 'Park Jun-Ho', 'Park Jun Ho', 'Park, Jun-Ho', 'Park, Jun Ho']) {
        expect(await clientModule.getAuthor(typed), typed).toMatchObject({ resolved: true, bai: 'Junho.Park.1' });
      }
      expect(await clientModule.getAuthor('de la Cruz, Junho')).toMatchObject({ resolved: true, bai: 'Jun.Ho.de.la.Cruz.1' });
      // Hyphenated given word keeps both halves when joined and is not clobbered by splitting one half.
      mockFetch.mockClear();
      expect(await clientModule.getAuthor('Jean-Pierre Vance')).toMatchObject({ resolved: true, bai: 'Jeanpierre.Vance.1' });
      expect(authorQueries().some((q) => q.includes('Pi erre Vance'))).toBe(false);
    });

    it('joins hyphen-split parts with AND in accent-insensitive queries', async () => {
      serve([
        author(207, { name: { preferred_name: 'Zhen-Hao Zhou', value: 'Zhou, Zhen-Hao' }, ids: [{ schema: 'INSPIRE BAI', value: 'Zhen.Hao.Zhou.7' }] }),
      ]);

      mockFetch.mockClear();
      await clientModule.getAuthor('Zhen-Hao Zhou');
      const accentQuery = authorQueries().find((q) => q.includes('?'));
      expect(accentQuery).toBe('name.value:((?h?? AND H??) AND (?h??)) OR name.name_variants:((?h?? AND H??) AND (?h??)) OR name.previous_names:((?h?? AND H??) AND (?h??))');
    });

    it('does not report spacing, hyphenation, joined initials, or NFD-equivalent accents as accent differences', async () => {
      serve([
        author(208, { name: { preferred_name: 'Zhen-Hao Zhou', value: 'Zhou, Zhen-Hao' }, ids: [{ schema: 'INSPIRE BAI', value: 'Zhen.Hao.Zhou.8' }] }),
        author(209, { name: { preferred_name: 'Wei-Hao Lang', value: 'Lang, Wei-Hao' }, ids: [{ schema: 'INSPIRE BAI', value: 'Wei.Hao.Lang.1' }] }),
        author(210, { name: { preferred_name: 'Zhi Gang Fang', value: 'Fang, Zhi Gang' }, ids: [{ schema: 'INSPIRE BAI', value: 'Zhi.Gang.Fang.1' }] }),
        author(211, { name: { preferred_name: 'Mika Dénert', value: 'Dénert, Mika' }, ids: [{ schema: 'INSPIRE BAI', value: 'Mika.Denert.9' }] }),
      ]);

      for (const typed of ['Zhen Hao Zhou', 'ZH Zhou', 'Lang, Wei', 'Zhigang Fang', 'Mika De\u0301nert']) {
        const res = await clientModule.getAuthor(typed);
        expect(res.note ?? '', typed).not.toContain('accents other than those typed');
      }
    });

    it('finds records through schema-documented previous_names in both First Last and Last, First forms', async () => {
      serve([
        author(212, {
          name: { preferred_name: 'Nora Lindqvist', value: 'Lindqvist, Nora', previous_names: ['Nora Vestergaard'] },
          ids: [{ schema: 'INSPIRE BAI', value: 'Nora.Lindqvist.1' }],
        }),
        author(213, {
          name: { preferred_name: 'Claire Moreau', value: 'Moreau, Claire', previous_names: ['Fontaine, Claire'] },
          ids: [{ schema: 'INSPIRE BAI', value: 'Claire.Moreau.1' }],
        }),
      ]);

      const byPreferredPrev = await clientModule.getAuthor('Nora Vestergaard');
      expect(byPreferredPrev).toMatchObject({ resolved: true, bai: 'Nora.Lindqvist.1' });
      expect(byPreferredPrev.note).toContain('matches a previous name of the record');

      const byIndexedPrev = await clientModule.getAuthor('Claire Fontaine');
      expect(byIndexedPrev).toMatchObject({ resolved: true, bai: 'Claire.Moreau.1' });
      expect(byIndexedPrev.note).toContain('matches a previous name of the record');
    });

    it('keeps familyFirstOnly true for comma-formatted name_variants and allows comma hyphen-to-space preferred names', async () => {
      serve([
        author(214, {
          name: { preferred_name: 'Mira-Len Chambers', value: 'Chambers, Mira-Len', name_variants: ['Okafor, Tunde-Ayo'] },
          ids: [{ schema: 'INSPIRE BAI', value: 'Mira.Len.Chambers.1' }],
        }),
        author(215, {
          name: { preferred_name: 'Juan Garcia Lopez', value: 'Garcia-Lopez de la Torre, Juan' },
          ids: [{ schema: 'INSPIRE BAI', value: 'Juan.Garcia.Lopez.1' }],
        }),
      ]);

      const viaVariantFamilyFirst = await clientModule.getAuthor('Okafor Tunde-Ayo');
      expect(viaVariantFamilyFirst).toMatchObject({ resolved: true, bai: 'Mira.Len.Chambers.1' });
      expect(viaVariantFamilyFirst.note).toContain('family name first');

      const hyphenToSpace = await clientModule.getAuthor('Garcia-Lopez, Juan');
      expect(hyphenToSpace).toMatchObject({ resolved: true, bai: 'Juan.Garcia.Lopez.1' });
    });

    it('treats a full 1000-record accent page without hits.total as truncated', async () => {
      mockFetch.mockImplementation(async (input: string | URL) => {
        const url = new URL(String(input));
        const size = Number(url.searchParams.get('size') ?? 10);
        const q = url.searchParams.get('q') ?? '';
        if (q.includes('?') && size === 1000) {
          const hits = [
            { metadata: author(216, { name: { preferred_name: 'Mika Dénert', value: 'Dénert, Mika' }, ids: [{ schema: 'INSPIRE BAI', value: 'Mika.Denert.16' }] }) },
            ...Array.from({ length: 999 }, (_, i) => ({
              metadata: { control_number: 8500 + i, stub: true, name: { value: `Denert, Stub${i}` }, ids: [{ schema: 'INSPIRE BAI', value: `Stub.Denert.${i}` }] },
            })),
          ];
          return ok({ hits: { hits } }); // hits.total intentionally absent
        }
        return ok({ hits: { total: 0, hits: [] } });
      });

      const res = await clientModule.getAuthor('Mika Denert');
      expect(res).toMatchObject({ resolved: false, ambiguous: true });
      expect(res.note).toContain('cut off after 1000 matching author records');
    });

    it('does not route a DOI containing a slash to the BAI lookup', async () => {
      serve([]);
      mockFetch.mockClear();
      await expect(clientModule.getAuthor('10.1103/PhysRevD.90.015004')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(authorQueries().some((q) => q.startsWith('ids.value:'))).toBe(false);
    });
  });

  describe('getAuthorPapers', () => {
    const authorRecord = {
      control_number: 11,
      name: { preferred_name: 'Ann Example', value: 'Example, Ann' },
      ids: [{ schema: 'INSPIRE BAI', value: 'Ann.Example.1' }],
      positions: [{ institution: 'Example University', current: true }],
    };
    const feed = { hits: { total: 7, hits: [{ metadata: { control_number: '55', titles: [{ title: 'Test Paper' }], authors: [] } }] } };

    it('lists the literature signed with the resolved BAI', async () => {
      mockFetch
        .mockResolvedValueOnce(ok({ hits: { total: 1, hits: [{ metadata: authorRecord }] } }))
        .mockResolvedValueOnce(ok(feed));

      const result = await clientModule.getAuthorPapers('Ann.Example.1', { size: 5, sort: 'mostrecent' });

      // The listing is the count; no separate paper-count request is made.
      expect(requestedUrls().map(requestedQuery)).toEqual(['ids.value:Ann.Example.1', 'a:Ann.Example.1']);
      expect(requestedUrls()[1]).toContain('size=5');
      expect(requestedUrls()[1]).toContain('sort=mostrecent');
      expect(result).toMatchObject({ author: { bai: 'Ann.Example.1', name: 'Ann Example', recid: 11 }, total: 7 });
      expect(result.papers[0].recid).toBe('55');
    });

    it('defaults to a page of 25', async () => {
      mockFetch
        .mockResolvedValueOnce(ok({ metadata: authorRecord }))
        .mockResolvedValueOnce(ok(feed));

      await clientModule.getAuthorPapers('11');

      expect(requestedUrls()[0]).toContain('/api/authors/11');
      expect(requestedUrls()[1]).toContain('size=25');
    });

    const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });
    // Tokens as INSPIRE indexes them: whitespace, commas and hyphens separate
    // them, an apostrophe stays inside, and a run of dotted initials
    // ("G.W.") is one token of its own.
    const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}'.]+/u).flatMap((piece) => piece.split('-')).filter(Boolean)
      .map((piece) => (/^(\p{L}\.)+\p{L}\.?$/u.test(piece) ? piece : piece.replace(/\.+$/, ''))).filter(Boolean);
    const containsPhrase = (field: string | undefined, phrase: string): boolean => {
      const haystack = words(field ?? '');
      const needle = words(phrase);
      return needle.length > 0 && haystack.some((_, i) => needle.every((word, j) => haystack[i + j] === word));
    };

    type RecordLike = {
      control_number: number;
      stub?: boolean;
      name?: {
        preferred_name?: string;
        value?: string;
        native_names?: string[];
        name_variants?: string[];
        previous_names?: string[];
        numeration?: string;
      };
      ids?: { schema?: string; value?: string }[];
      positions?: { institution?: string; current?: boolean; rank?: string }[];
      advisors?: { name?: string; hidden?: boolean }[];
      arxiv_categories?: string[];
    };

    /**
     * Answer INSPIRE requests from a fixed set of author records, each query
     * form the way INSPIRE answers it: `ids.value:` matches a BAI exactly;
     * `name.preferred_name:"…"` and `name.value:"…"` match a phrase of whole
     * tokens inside the indexed field, so an initial matches no full name; a
     * placeholder record may lack a preferred name; pages are cut at the
     * requested size and the total is reported; the literature index reports a
     * BAI's paper count.
     */
    const serve = (records: RecordLike[], paperCounts: Record<string, number> = {}) => {
      mockFetch.mockImplementation(async (input: string | URL) => {
        const url = new URL(String(input));
        const page = Number(url.searchParams.get('page') ?? 1);
        const size = Number(url.searchParams.get('size') ?? 10);
        const q = url.searchParams.get('q') ?? '';
        const paged = (hits: RecordLike[]) => ok({
          hits: { total: hits.length, hits: hits.slice((page - 1) * size, page * size).map((metadata) => ({ metadata })) },
        });
        if (url.pathname.endsWith('/literature')) return ok({ hits: { total: paperCounts[q.replace(/^a:/, '')] ?? 0, hits: [] } });
        const direct = /\/authors\/(\d+)$/.exec(url.pathname);
        if (direct) {
          const record = records.find((entry) => String(entry.control_number) === direct[1]);
          return record ? ok({ metadata: record }) : { ok: false, status: 404 };
        }
        // The query string syntax of INSPIRE's author search: `field:"phrase"`, phrases joined by OR,
        // and terms joined by AND inside parentheses, `?` standing for any one character.
        const nameTexts = (record: RecordLike, field: string): string[] => (field === 'name.value'
          ? [record.name?.value ?? '']
          : field === 'name.preferred_name'
            ? [record.name?.preferred_name ?? '']
            : field === 'name.previous_names'
              ? record.name?.previous_names ?? []
              : record.name?.name_variants ?? []);
        const clauseMatches = (record: RecordLike, text: string): boolean => {
          const clause = /^(ids\.value|name\.[a-z_]+):"?(.*?)"?$/.exec(text.trim());
          if (!clause) return false;
          const [, field, phrase] = clause;
          if (field === 'ids.value') return Boolean(record.ids?.some((id) => id.schema === 'INSPIRE BAI' && id.value === phrase));
          return nameTexts(record, field).some((value) => containsPhrase(value, phrase));
        };
        const termsOf = (record: RecordLike, field: string, terms: string[]): boolean => {
          const haystack = nameTexts(record, field).flatMap((value) => words(value));
          return terms.every((term) => haystack.some((token) => new RegExp(`^${term.toLowerCase().replace(/\?/g, '.')}$`, 'u').test(token)));
        };
        // Terms joined by AND and OR, with parentheses for the grouping, as INSPIRE's query string syntax reads them.
        const expressionMatches = (record: RecordLike, field: string, expression: string): boolean => {
          const tokens = expression.match(/\(|\)|AND|OR|[^\s()]+/g) ?? [];
          let at = 0;
          const term = (): boolean => {
            const token = tokens[at++];
            if (token === '(') {
              const inner = alternatives();
              at += 1; // the closing parenthesis
              return inner;
            }
            const haystack = nameTexts(record, field).flatMap((value) => words(value));
            return haystack.some((word) => new RegExp(`^${token.toLowerCase().replace(/\?/g, '.')}$`, 'u').test(word));
          };
          const required = (): boolean => {
            let value = term();
            while (tokens[at] === 'AND') { at += 1; const next = term(); value = next && value; }
            return value;
          };
          const alternatives = (): boolean => {
            let value = required();
            while (tokens[at] === 'OR') { at += 1; const next = required(); value = next || value; }
            return value;
          };
          return alternatives();
        };
        const partMatches = (record: RecordLike, text: string): boolean => {
          const numbers = /^control_number:\((.+)\)$/.exec(text.trim());
          if (numbers) return numbers[1].split(' OR ').includes(String(record.control_number));
          const phraseGroup = /^(name\.[a-z_]+):\((.+\")\)$/.exec(text.trim());
          if (phraseGroup) return phraseGroup[2].split(' OR ').some((phrase) => clauseMatches(record, `${phraseGroup[1]}:${phrase}`));
          const expression = /^(name\.[a-z_]+):(.+)$/.exec(text.trim());
          if (expression && (expression[2].includes('(') || expression[2].includes('?'))) return expressionMatches(record, expression[1], expression[2]);
          return clauseMatches(record, text);
        };
        // Alternatives joined by OR at the top level only; inside parentheses the OR belongs to the field's expression.
        const alternatives: string[] = [];
        let depth = 0; let start = 0;
        for (let i = 0; i < q.length; i += 1) {
          if (q[i] === '(') depth += 1;
          if (q[i] === ')') depth -= 1;
          if (depth === 0 && q.startsWith(' OR ', i)) { alternatives.push(q.slice(start, i)); start = i + 4; i += 3; }
        }
        alternatives.push(q.slice(start));
        if (!alternatives.every((text) => /^(ids\.value|name\.[a-z_]+|control_number):/.test(text.trim()))) return paged([]);
        return paged(records.filter((record) => alternatives.some((text) => partMatches(record, text))));
      });
    };

    const author = (control_number: number, overrides: Record<string, unknown> = {}): RecordLike => ({
      control_number,
      name: { preferred_name: 'Ann Example', value: 'Example, Ann' },
      ids: [{ schema: 'INSPIRE BAI', value: 'Ann.Example.1' }],
      positions: [],
      ...overrides,
    });

    it('refuses a name carried by several authors and names them', async () => {
      const other = author(12, { ids: [{ schema: 'INSPIRE BAI', value: 'Ann.Example.2' }] });
      serve([author(11), other], { 'Ann.Example.1': 3, 'Ann.Example.2': 9 });

      await expect(clientModule.getAuthorPapers('Ann Example')).rejects.toMatchObject({
        code: 'INVALID_PARAMS',
        message: expect.stringContaining('2 candidates found'),
        data: { candidates: expect.arrayContaining([expect.objectContaining({ recid: 11 }), expect.objectContaining({ recid: 12 })]) },
      });
      // No literature request is made until a single author is resolved.
      expect(requestedUrls().filter((url) => url.includes('/literature?'))).toHaveLength(0);
    });

    it('says when the author record is a placeholder, also next to a warning of the search', async () => {
      const placeholder = { control_number: 77, stub: true, name: { value: 'Example, Z. H.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Zed.Example.9' }] };
      serve([placeholder]);

      const result = await clientModule.getAuthorPapers('77', { size: 5 });
      expect(result.author).toMatchObject({ bai: 'Zed.Example.9', stub: true });
      expect(result.warning).toBe('This is an auto-generated placeholder record without a curated name or affiliation; its BAI collects every paper signed with that bare name, which may belong to several people.');

      // A broad placeholder signature is just where both warnings matter.
      const broadPlaceholder = { control_number: 78, stub: true, name: { value: 'Example, Z. J.' }, ids: [{ schema: 'INSPIRE BAI', value: 'Zed.Example.8' }] };
      serve([broadPlaceholder], { 'Zed.Example.8': 10001 });
      const broad = await clientModule.getAuthorPapers('78', { size: 5 });
      expect(broad.warning).toContain('Results exceed INSPIRE API limit');
      expect(broad.warning).toContain('auto-generated placeholder record');
    });

    it('counts every candidate when refusing a name carried by many authors', async () => {
      serve(Array.from({ length: 25 }, (_, i) => author(6000 + i, {
        name: { preferred_name: `Zed${i} Common`, value: `Common, Zed${i}` },
        ids: [{ schema: 'INSPIRE BAI', value: `Zed${i}.Common.1` }],
      })));

      const failure = await clientModule.getAuthorPapers('Common').catch((err: unknown) => err);

      expect(failure).toMatchObject({
        code: 'INVALID_PARAMS',
        message: expect.stringContaining('25 candidates found'),
        data: { omitted_candidates: 5 },
      });
    });

    it('asks INSPIRE nothing for a name that holds no letters', async () => {
      serve([]);

      await expect(clientModule.getAuthor('""')).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Author not found' });
      expect(requestedUrls()).toHaveLength(0);
    });

    it('explains why a single candidate was refused when its search was cut off', async () => {
      serve([
        author(31, { name: { preferred_name: 'Ann Common', value: 'Common, Ann' }, ids: [{ schema: 'INSPIRE BAI', value: 'Ann.Common.1' }] }),
        ...Array.from({ length: 100 }, (_, i) => author(5000 + i, { name: { preferred_name: 'Zed Common', value: 'Common, Zed' }, ids: [{ schema: 'INSPIRE BAI', value: `Zed.Common.${i + 1}` }] })),
      ]);

      const failure = await clientModule.getAuthorPapers('A. Common').catch((err: unknown) => err);

      expect(failure).toMatchObject({
        code: 'INVALID_PARAMS',
        message: expect.stringContaining('1 candidate found'),
        data: { note: expect.stringContaining('may be incomplete'), candidates: [expect.objectContaining({ bai: 'Ann.Common.1' })] },
      });
      expect(requestedUrls().filter((url) => url.includes('/literature?'))).toHaveLength(0);
    });
  });

  describe('author record ids in search queries', () => {
    const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });
    // Tokens as INSPIRE indexes them: whitespace, commas and hyphens separate
    // them, an apostrophe stays inside, and a run of dotted initials
    // ("G.W.") is one token of its own.
    const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}'.]+/u).flatMap((piece) => piece.split('-')).filter(Boolean)
      .map((piece) => (/^(\p{L}\.)+\p{L}\.?$/u.test(piece) ? piece : piece.replace(/\.+$/, ''))).filter(Boolean);
    const containsPhrase = (field: string | undefined, phrase: string): boolean => {
      const haystack = words(field ?? '');
      const needle = words(phrase);
      return needle.length > 0 && haystack.some((_, i) => needle.every((word, j) => haystack[i + j] === word));
    };

    type RecordLike = {
      control_number: number;
      stub?: boolean;
      name?: {
        preferred_name?: string;
        value?: string;
        native_names?: string[];
        name_variants?: string[];
        previous_names?: string[];
        numeration?: string;
      };
      ids?: { schema?: string; value?: string }[];
      positions?: { institution?: string; current?: boolean; rank?: string }[];
      advisors?: { name?: string; hidden?: boolean }[];
      arxiv_categories?: string[];
    };

    /**
     * Answer INSPIRE requests from a fixed set of author records, each query
     * form the way INSPIRE answers it: `ids.value:` matches a BAI exactly;
     * `name.preferred_name:"…"` and `name.value:"…"` match a phrase of whole
     * tokens inside the indexed field, so an initial matches no full name; a
     * placeholder record may lack a preferred name; pages are cut at the
     * requested size and the total is reported; the literature index reports a
     * BAI's paper count.
     */
    const serve = (records: RecordLike[], paperCounts: Record<string, number> = {}) => {
      mockFetch.mockImplementation(async (input: string | URL) => {
        const url = new URL(String(input));
        const page = Number(url.searchParams.get('page') ?? 1);
        const size = Number(url.searchParams.get('size') ?? 10);
        const q = url.searchParams.get('q') ?? '';
        const paged = (hits: RecordLike[]) => ok({
          hits: { total: hits.length, hits: hits.slice((page - 1) * size, page * size).map((metadata) => ({ metadata })) },
        });
        if (url.pathname.endsWith('/literature')) return ok({ hits: { total: paperCounts[q.replace(/^a:/, '')] ?? 0, hits: [] } });
        const direct = /\/authors\/(\d+)$/.exec(url.pathname);
        if (direct) {
          const record = records.find((entry) => String(entry.control_number) === direct[1]);
          return record ? ok({ metadata: record }) : { ok: false, status: 404 };
        }
        const query = /^(ids\.value|name\.preferred_name|name\.value):"?([^"]*)"?$/.exec(q);
        if (!query) return paged([]);
        const [, field, phrase] = query;
        return paged(records.filter((record) => field === 'ids.value'
          ? Boolean(record.ids?.some((id) => id.schema === 'INSPIRE BAI' && id.value === phrase))
          : containsPhrase(field === 'name.preferred_name' ? record.name?.preferred_name : record.name?.value, phrase)));
      });
    };

    const record = (control_number: number, bai: string): RecordLike => ({ control_number, name: { value: bai }, ids: [{ schema: 'INSPIRE BAI', value: bai }] });
    /** Author lookups by record id and a literature index with no papers. */
    const serveAuthors = (records: RecordLike[]) => serve(records);
    const lookups = () => requestedUrls().filter((url) => url.includes('/api/authors/'));
    const literatureQueries = () => requestedUrls().filter((url) => url.includes('/literature?')).map(requestedQuery);

    it('rewrites a:<author record id> to the author BAI before searching', async () => {
      serveAuthors([record(123456, 'Ann.Example.1')]);

      const result = await clientModule.search('a:"123456" and t:test');

      expect(lookups()).toEqual([expect.stringContaining('/api/authors/123456')]);
      // Title terms keep the existing prefix wildcard; the author reference is replaced as a whole.
      expect(literatureQueries()).toEqual(['a:Ann.Example.1 and t:test*']);
      expect(result.total).toBe(0);
      expect(result.warning).toBeUndefined();
    });

    it('keeps the operator as typed, its case and a negation', async () => {
      serveAuthors([record(111, 'First.1'), record(222, 'Second.1')]);

      await clientModule.search('author:111 and A:222 and -a:111', { size: 5 });

      expect(literatureQueries()).toEqual(['author:First.1 and A:Second.1 and -a:First.1']);
    });

    it('replaces every reference at its own position', async () => {
      serveAuthors([record(111, 'First.1'), record(222, 'Second.1')]);

      await clientModule.search('a:111 and a:222');

      expect(literatureQueries()).toEqual(['a:First.1 and a:Second.1']);
    });

    it('strips zero padding from an author record reference', async () => {
      serveAuthors([record(123456, 'Ann.Example.1')]);

      await clientModule.search('a:00123456', { size: 5 });

      expect(lookups()).toEqual([expect.stringContaining('/api/authors/123456')]);
      expect(literatureQueries()).toEqual(['a:Ann.Example.1']);
    });

    it('resolves an author record once and reuses the BAI for later pages and calls', async () => {
      serveAuthors([record(123456, 'Ann.Example.1')]);

      await clientModule.search('a:123456', { size: 10 });
      await clientModule.search('a:123456', { size: 25 });
      await clientModule.search('a:123456', { size: 25, page: 2 });

      expect(lookups()).toHaveLength(1);
      expect(literatureQueries()).toEqual(['a:Ann.Example.1', 'a:Ann.Example.1', 'a:Ann.Example.1']);
    });

    it('looks up at most five distinct author record ids for one query and reports the rest', async () => {
      const ids = [111, 222, 333, 444, 555, 666, 777];
      serveAuthors(ids.map((id) => record(id, `Author.${id}`)));

      const result = await clientModule.search(ids.map((id) => `a:${id}`).join(' and '), { size: 5 });

      expect(lookups()).toHaveLength(5);
      expect(literatureQueries()).toEqual([
        'a:Author.111 and a:Author.222 and a:Author.333 and a:Author.444 and a:Author.555 and a:666 and a:777',
      ]);
      expect(result.warning).toBe(
        'The author record id(s) 666, 777 were not resolved to a BAI (only the first 5 per query are looked up); INSPIRE searches literature by BAI, not by author record id.',
      );
    });

    it('leaves quoted phrases and other fields alone', async () => {
      serveAuthors([record(123456, 'Ann.Example.1'), record(654321, 'Ben.Example.1')]);

      await clientModule.search('fulltext:"a:123456" and t:\'a:123456\' and -"a:123456" and recid:123 and ac:1 and a:Ann.Example.1 and doi:10.1/a:123456 and a:654321', { size: 5 });

      expect(lookups()).toEqual([expect.stringContaining('/api/authors/654321')]);
      expect(literatureQueries()).toEqual([
        'fulltext:"a:123456" and t:\'a:123456\'* and -"a:123456" and recid:123 and ac:1 and a:Ann.Example.1 and doi:10.1/a:123456 and a:Ben.Example.1',
      ]);
    });

    // Inside a phrase a backslash escapes the closing quote, for either quote character.
    it('does not end a quoted phrase at an escaped quote', async () => {
      serveAuthors([record(123456, 'Ann.Example.1'), record(654321, 'Ben.Example.1')]);

      await clientModule.search("t:'O\\'Brien a:123456' and t:\"O\\\"Brien a:123456\" and a:654321", { size: 5 });

      expect(lookups()).toEqual([expect.stringContaining('/api/authors/654321')]);
      // The operands inside the phrases stay as typed; only the one outside is rewritten.
      // (The singular/plural wildcard pass leaves its own marks on the phrases.)
      const [query] = literatureQueries();
      expect(query).toContain('a:Ben.Example.1');
      expect(query).not.toContain('a:Ann.Example.1');
      expect(query.match(/a:123456/g)).toHaveLength(2);
    });

    // INSPIRE reads a surname with a leading apostrophe after the author
    // operator as a name, not as the opening of a phrase.
    it('resolves an author record id that follows a surname with a leading apostrophe', async () => {
      serveAuthors([record(123456, 'Ann.Example.1')]);

      for (const query of ["a:'t Hart and a:123456 and a:O'Brien", "A:'t Hart and a:123456", "-a:'t Hart and a:123456", "author:'t Hart and a:123456", "au:'t Hart and a:123456 and t 'boson'", "fa:'t Hart and a:123456", "firstauthor:'t Hart and a:123456"]) {
        await clientModule.search(query, { size: 5 });
      }

      // The record was looked up once and reused.
      expect(lookups()).toHaveLength(1);
      const inputs = ["a:'t Hart and a:123456 and a:O'Brien", "A:'t Hart and a:123456", "-a:'t Hart and a:123456", "author:'t Hart and a:123456", "au:'t Hart and a:123456 and t 'boson'", "fa:'t Hart and a:123456", "firstauthor:'t Hart and a:123456"];
      expect(literatureQueries()).toEqual(inputs.map((query) => query.replace(/a:123456/, 'a:Ann.Example.1')));
    });

    it('is not thrown off by apostrophes in names before an author reference', async () => {
      serveAuthors([record(123456, 'Ann.Example.1')]);

      await clientModule.search("a:O'Brien and t:Example's and a:123456", { size: 5 });

      expect(lookups()).toEqual([expect.stringContaining('/api/authors/123456')]);
      expect(literatureQueries()).toEqual(["a:O'Brien and t:Example's* and a:Ann.Example.1"]);
    });

    it('does not read the digits of an identifier that continues with a hyphen as a record id', async () => {
      serveAuthors([record(1234, 'Ann.Example.1'), record(11, 'Ann.Example.1')]);

      for (const query of ['a:0000-0002-7752-6073', 'a:1234-567', 'a:11/22']) {
        await clientModule.search(query, { size: 5 });
      }

      expect(lookups()).toHaveLength(0);
      expect(literatureQueries()).toEqual(['a:0000-0002-7752-6073', 'a:1234-567', 'a:11/22']);
    });

    it('accepts a zero-padded record id of up to twelve digits', async () => {
      serveAuthors([record(11, 'Ann.Example.1')]);

      await clientModule.search('a:000000000011', { size: 5 });

      expect(lookups()).toEqual([expect.stringContaining('/api/authors/11')]);
      expect(literatureQueries()).toEqual(['a:Ann.Example.1']);
    });

    // An auto-generated placeholder record names no single person: its BAI collects
    // the papers of a bare signature. The reference is left as typed and said so.
    it('does not rewrite a reference to a placeholder record, and says why', async () => {
      serveAuthors([{ ...record(77, 'Zed.Example.9'), stub: true, name: { value: 'Example, Z. H.' } }]);

      const result = await clientModule.search('a:77 and t:neutrino', { size: 5 });

      expect(literatureQueries()).toEqual(['a:77 and t:neutrino*']);
      expect(result.warning).toContain('auto-generated placeholder records whose BAI collects every paper');
      expect(result.warning).toContain('Zed.Example.9');
      expect(result.warning).toContain('Search with a:<BAI> to include those papers');
      // The placeholder is remembered as such.
      await clientModule.search('a:77', { size: 5 });
      expect(lookups()).toHaveLength(1);
    });

    it('leaves a reference unchanged and warns when the id is not an author record', async () => {
      serveAuthors([]);

      const result = await clientModule.search('a:123456 and t:test', { size: 5 });

      expect(literatureQueries()).toEqual(['a:123456 and t:test*']);
      expect(result.warning).toBe(
        'The author record id(s) 123456 were not resolved to a BAI; INSPIRE searches literature by BAI, not by author record id.',
      );
    });

    it('expands documented au:, fa:, first-author:, firstauthor:, ea:, and + prefixed author record ids', async () => {
      serveAuthors([record(123456, 'Ann.Example.1'), record(654321, 'Ben.Example.1')]);

      await clientModule.search('au:123456 +a:654321', { size: 5 });
      await clientModule.search('fa:123456 or first-author:654321 or firstauthor:123456 or ea:654321', { size: 5 });

      expect(literatureQueries()).toEqual([
        'au:Ann.Example.1 +a:Ben.Example.1',
        'fa:Ann.Example.1 or first-author:Ben.Example.1 or firstauthor:Ann.Example.1 or ea:Ben.Example.1',
      ]);
    });

    it('keeps both warnings when the search also exceeds the result limit', async () => {
      serveAuthors([]);
      const serveMissingAuthor = mockFetch.getMockImplementation()!;
      mockFetch.mockImplementation(async (input: string | URL) => {
        const url = new URL(String(input));
        if (!url.pathname.endsWith('/literature')) return serveMissingAuthor(input);
        return { ok: true, status: 200, json: () => Promise.resolve({ hits: { total: 10001, hits: [] }, links: {} }) };
      });

      const result = await clientModule.search('a:123456 or t:QCD', { size: 5 });

      expect(result.warning).toBe(
        'Incomplete INSPIRE page. Check record IDs and continuation before claiming coverage. Results exceed INSPIRE API limit (10000). Consider narrowing your search. The author record id(s) 123456 were not resolved to a BAI; INSPIRE searches literature by BAI, not by author record id.',
      );
    });

    it('does not resolve references that cannot be read and does not cache the failure', async () => {
      serveAuthors([record(123456, 'Ann.Example.1')]);
      mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });
      const result = await clientModule.search('a:123456 and t:test', { size: 5 });
      expect(result.warning).toContain('123456');

      const retry = await clientModule.search('a:123456 and t:test', { size: 5 });
      expect(lookups()).toHaveLength(2);
      expect(retry.warning).toBeUndefined();
    });
  });

  describe('literature lookups given an author record id', () => {
    const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });
    const authorRecord = {
      control_number: 123456,
      name: { preferred_name: 'Ann Example', value: 'Example, Ann' },
      ids: [{ schema: 'INSPIRE BAI', value: 'Ann.Example.1' }],
    };

    it('names the author record when a digit identifier misses the literature', async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: false, status: 404 })
        .mockResolvedValueOnce(ok({ metadata: authorRecord }));

      await expect(clientModule.getPaperExplained('123456')).rejects.toMatchObject({
        code: 'NOT_FOUND',
        retryable: false,
        message: expect.stringContaining('It is an INSPIRE author record (BAI Ann.Example.1, Ann Example)'),
        data: {
          status: 404,
          recid: '123456',
          author: { recid: 123456, bai: 'Ann.Example.1', inspire_url: 'https://inspirehep.net/authors/123456' },
        },
      });
    });

    it('keeps the original miss when no author record has that id or the check fails', async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: false, status: 404 })
        .mockResolvedValueOnce({ ok: false, status: 404 });

      await expect(clientModule.getPaperExplained('123456')).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'No INSPIRE literature record found for this identifier. Search by title and author with inspire_search to identify the intended paper.',
      });

      mockFetch
        .mockResolvedValueOnce({ ok: false, status: 404 })
        .mockResolvedValueOnce({ ok: false, status: 503 });

      await expect(clientModule.getPaperExplained('123456')).rejects.toMatchObject({
        code: 'NOT_FOUND',
        data: { status: 404, recid: '123456' },
      });
    });

    // Batch tools look up many records through getPaper; they keep to one request per record.
    it('keeps the plain record lookup to one request', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });

      await expect(clientModule.getPaper('123456')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(requestedUrls()).toHaveLength(1);
    });
  });

  describe('getByArxiv', () => {
    it('accepts arXiv: prefix and strips version suffix', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          metadata: {
            control_number: '2914144',
            titles: [{ title: 'Test by arXiv' }],
            authors: [],
            arxiv_eprints: [{ value: '2504.14997' }],
          },
        }),
      });

      const result = await clientModule.getByArxiv('arXiv:2504.14997v2');

      expect(result.recid).toBe('2914144');
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/arxiv/2504.14997'),
        expect.any(Object)
      );
    });

    it('throws INVALID_PARAMS on malformed arXiv identifier', async () => {
      await expect(clientModule.getByArxiv('arXiv:not-a-valid-id')).rejects.toMatchObject({
        code: 'INVALID_PARAMS',
      });
    });
  });

  describe('direct INSPIRE literature record lookups', () => {
    const lookups = [
      { name: 'record', lookup: () => clientModule.getPaper('123'), fields: { recid: '123' } },
      { name: 'references', lookup: () => clientModule.getReferences('123'), fields: { recid: '123' } },
      { name: 'DOI', lookup: () => clientModule.getByDoi('10.1000/example'), fields: { doi: '10.1000/example' } },
      { name: 'arXiv', lookup: () => clientModule.getByArxiv('arXiv:2504.14997v2'), fields: {
        input_arxiv_id: 'arXiv:2504.14997v2', normalized_arxiv_id: '2504.14997',
      } },
    ];

    it.each(lookups)('reports a $name miss separately from a provider outage', async ({ name, lookup, fields }) => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });
      await expect(lookup()).rejects.toMatchObject({
        code: 'NOT_FOUND', retryable: false, data: { status: 404, url: expect.any(String), ...fields },
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });
      await expect(lookup()).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR', retryable: true, data: { status: 503, ...fields },
      });
    });
  });
});
