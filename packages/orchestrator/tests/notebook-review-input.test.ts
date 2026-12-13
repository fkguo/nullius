import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { assessNotebookReviewReport, notebookReviewSections, type NotebookReviewScope } from '../src/notebook-content-review.js';
import { byteQuotation, locateQuotation, notebookReply } from '../src/notebook-review-input.js';

describe('notebook reviewer inputs', () => {
  it('reads plain and wrapped verdicts without rewriting content', () => {
    const input = JSON.stringify({ verdict: ' pass ', quote: 'x² ≤ 1.2, "verdict": "FAIL"' });
    for (const raw of [input, '\uFEFF~~~Json\r\n' + input + '\r\n~~~~']) {
      expect(notebookReply(Buffer.from(raw))).toEqual({ verdict: 'PASS', quote: JSON.parse(input).quote });
    }
  });
  it.each([
    '{"verdict":"FAIL","ver\\u0064ict":"PASS"}', '{"a":[{"status":"incomplete","status":"complete"}]}',
    '~~~json\n{}\n~~~\n{}', '~~~json\n{}\n~~', '{} Correction', '[] {}',
  ])('does not select among conflicting or incomplete answers: %s', text => {
    expect(() => notebookReply(Buffer.from(text))).toThrow();
  });
  it.each(['9007199254740993', '-9007199254740993', '1e400', '1e-400', '1.0000000000000001'])(
    'refuses a numeric field that would silently change value: %s', literal => {
      expect(() => notebookReply(Buffer.from('{"results":[{"n":' + literal + '}]}'))).toThrow(/number/);
    });
  it('keeps equivalent decimal spellings and exact identifiers in strings', () => {
    const raw = '{"values":[9007199254740991,1.0,20e-1,1.20e-3,-0.5],"quote":"9007199254740993, 1e400"}';
    expect(notebookReply(Buffer.from(raw))).toEqual({
      values: [Number.MAX_SAFE_INTEGER, 1, 2, 0.0012, -0.5], quote: '9007199254740993, 1e400',
    });
  });
  it('grounds reflow in the original text and preserves scientific distinctions', () => {
    const original = 'The sign is −1.\r\n  The units are m s.';
    expect(locateQuotation('λ: ' + original, original.replace(/\s+/g, ' '))).toEqual({ start: 3, original });
    for (const altered of [original.replace('−', ''), original.replace('m s', 'ms'), original.replace('1', '2')])
      expect(() => locateQuotation(original, altered)).toThrow();
    expect(() => locateQuotation('a  a  a', 'a a')).toThrow();
    expect(locateQuotation('𝛾\n= 1', '𝛾 = 1')).toEqual({ start: 0, original: '𝛾\n= 1' });
    expect(() => locateQuotation('same\nsame', 'same', true)).toThrow();
  });
  it('counts exact and reflowed matches together, including overlaps', () => {
    for (const source of ['alpha  beta\nalpha beta', 'alpha beta\nalpha\r\n  beta']) {
      expect(() => locateQuotation(source, 'alpha beta')).toThrow(/ambiguous/);
    }
    expect(() => locateQuotation('a a\na', 'a a')).toThrow(/ambiguous/);
    expect(locateQuotation('𝛾\r\n  α\t  β', 'α β')).toEqual({ start: 6, original: 'α\t  β' });
    expect(locateQuotation('alpha beta', 'alpha beta')).toEqual({ start: 0, original: 'alpha beta' });
  });
  it('resolves repeated UTF-8 passages by byte range without clipping source tokens', () => {
    const bytes = Buffer.from('𝛾: 15 units, −15\r\n units, 15 units.');
    const first = bytes.indexOf('15');
    const last = bytes.lastIndexOf('15');
    const signed = bytes.indexOf('−');
    expect(() => byteQuotation(bytes, '15 units', 0, bytes.length, false)).toThrow(/ambiguous/);
    expect(byteQuotation(bytes, '15 units', last, last + 8, true).start_byte).toBe(last);
    const spellings = { start_byte: signed, end_byte: bytes.indexOf(',', signed), quote: '−15\r\n units' };
    expect(byteQuotation(bytes, '−15 units', 0, bytes.length, false)).toEqual(spellings);
    expect(byteQuotation(bytes, '−15 units', signed, spellings.end_byte, true)).toEqual(spellings);
    for (const exact of [true, false]) {
      expect(() => byteQuotation(bytes, '5 units', first + 1, first + 8, exact)).toThrow();
      expect(() => byteQuotation(bytes, '1', first, first + 1, exact)).toThrow();
      expect(() => byteQuotation(bytes, '15 units', signed + 3, spellings.end_byte, exact)).toThrow();
    }
  });
  it('never maps half a surrogate pair to a frozen UTF-8 byte range', () => {
    const bytes = Buffer.from('𝛾');
    for (const half of ['\ud835', '\udefe']) {
      expect(() => byteQuotation(bytes, half, 0, bytes.length, false)).toThrow();
    }
    expect(byteQuotation(bytes, '𝛾', 0, bytes.length, false)).toEqual({ start_byte: 0, end_byte: 4, quote: '𝛾' });
  });
});

describe('whole-notebook quotation coverage', () => {
  function assess(text: string, quote: string, location = '') {
    const path = 'research_notebook.md';
    const sections = notebookReviewSections(text);
    const sha256 = sections[0]!.sha256;
    const scope: NotebookReviewScope = {
      schema_version: 1, review_kind: 'notebook', extraction_policy: 'full_utf8_bytes_including_managed_blocks',
      notebook: { path, bytes: Buffer.byteLength(text), sha256, snapshot_ref: { uri: 'rep://runs/test/artifact/source', sha256 } },
      sections, dependencies: [], explicit_dependencies: [], directory_links: [], remote_links: [], run_states: [],
    };
    const scopeHash = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    const input = JSON.stringify({
      schema_version: 1, review_kind: 'notebook', verdict: 'pass', scope_sha256: scopeHash,
      summary: 'Check wording.', coverage_status: 'complete', dependency_closure: 'complete',
      sections: [{ section_id: sections[0]!.section_id, status: 'complete', reasoning: 'Original wording.',
        anchors: [{ quote }] }],
      dependencies: [], blocking_issues: [], missing_dependencies: [], cross_section_reasoning: 'One section.',
    }).replace('"quote":', location + '"quote":');
    return assessNotebookReviewReport(notebookReply(Buffer.from(input)), scope, new Map([[path, text]]), scopeHash);
  }
  it('accepts a repeated passage only when the supplied lines identify the body', () => {
    const check = (location = '') => assess('# alpha  beta\nalpha beta\nalpha\nbeta', 'alpha beta', location);
    expect(() => check()).toThrow(/ambiguous/);
    expect(() => check('"start_line":1,"end_line":4,')).toThrow(/ambiguous/);
    expect(() => check('"start_line":1,"end_line":1,')).toThrow(/heading/);
    expect(() => check('"start_line":2.0000000000000001,"end_line":2,')).toThrow(/number/);
    expect(check('"start_line":2,"end_line":2,').accepted).toBe(true);
    expect(check('"start_line":3,"end_line":4,').accepted).toBe(true);
  });
  it.each([
    ['The value is 15 units.', '5 units'], ['The value is\n15 units.', 'The value is 1'],
    ['Set xy here.', 'x'], ['At −15.', '15'], ['At -15.', '15'], ['At 1.5.', '1'], ['At 1.5.', '5'],
    ['Set −x here.', 'x'], ['Set -x here.', 'x'],
  ])('refuses a clipped quotation in %s: %s', (source, quote) => {
    expect(() => assess(source, quote)).toThrow(/original passage/);
    expect(() => assess(source, quote, '"start_line":1,"end_line":' + source.split('\n').length + ',')).toThrow(/original passage/);
  });
  it.each([
    ['The value is 15 units.', '15 units'], ['Set xy and x.', 'x'], ['The value is 15.', '15'],
    ['At 15 units and 5 units.', '5 units'], ['先检查单位和符号。', '检查单位'], ['测得15，差值为−1。', '15'],
    ['The value is −1.5.', '−1.5'], ['This is a short phrase in context.', 'a short phrase'],
  ])('accepts an intact quotation in %s: %s', (source, quote) => {
    expect(assess(source, quote).accepted).toBe(true);
  });
});
