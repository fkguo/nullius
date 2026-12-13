// Compare decimal values independently of notation. A fractional line number
// can otherwise round to an apparently valid integer before the range check.
function decimalValue(token: string): string {
  const [mantissa, exponent = '0'] = token.split(/[eE]/);
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = (whole + fraction).replace(/^-?0*/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const scale = Number(exponent) - fraction.length + digits.length - end;
  return (token.startsWith('-') ? '-' : '') + digits.slice(0, end) + 'e' + scale;
}

/** Interpret a single reviewer answer without changing the hashed artifact. */
export function notebookReply(bytes: Buffer): unknown {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  const fence = /^(\x60{3,}|~{3,})[ \t]*(?:json|md|markdown|text)?[ \t]*\r?\n([\s\S]*)\r?\n[ \t]*(\x60+|~+)$/i.exec(text);
  const body = fence && fence[3]!.startsWith(fence[1]!) ? fence[2]! : text;
  const value = JSON.parse(body);

  // JSON.parse has already checked syntax. Inspect raw keys and numbers in
  // the same pass, skipping complete strings (including quoted evidence).
  const stack: Set<string>[] = [];
  const tokens = /("(?:\\.|[^"\\])*")\s*:|"(?:\\.|[^"\\])*"|[{}]|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  for (const [token, key, number] of body.matchAll(tokens)) {
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (key) {
      const fields = stack.at(-1)!;
      const name = JSON.parse(key);
      if (fields.has(name)) throw new Error('duplicate field in notebook review');
      fields.add(name);
    } else if (number) {
      const parsed = Number(number);
      if (!Number.isFinite(parsed) || (Number.isInteger(parsed) && !Number.isSafeInteger(parsed))
        || decimalValue(number) !== decimalValue(String(parsed))) throw new Error('unsafe or rounded number in notebook review');
    }
  }
  if (typeof value?.verdict === 'string' && /^[\x00-\x7f]+$/.test(value.verdict.trim()))
    value.verdict = value.verdict.trim().toUpperCase();
  return value;
}

const reflow = (text: string) => text.replace(/[ \t\r\n]+/g, ' ');

// Protect identifiers and numbers without requiring spaces in CJK prose.
function cutsToken(left: string, right: string): boolean {
  const word = (c: string) => /[\p{L}\p{M}\p{N}_]/u.test(c)
    && !/[\p{Ideographic}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(c);
  const a = /.$/u.exec(left.slice(-2))?.[0] ?? '';
  const b = /^./u.exec(right)?.[0] ?? '';
  return (word(a) && word(b))
    || (/(?:[−±]|(?:^|[^\p{L}\p{N}_])[+\-])$/u.test(left) && word(b))
    || (/[+\-−±]$/.test(left) && /^\.?\p{N}/u.test(right))
    || (/\p{N}$/u.test(left) && /^[.,]\p{N}/u.test(right))
    || (/(?:\.|\p{N},)$/u.test(left) && /^\p{N}/u.test(right));
}

/** Count exact and reflowed occurrences together, including overlaps. */
export function locateQuotation(region: string, quote: string, unique = true, before = '', after = ''): { start: number; original: string } {
  const text = reflow(region);
  const needle = reflow(quote.trim());
  const error = 'review anchor must identify one original passage; specify its location if ambiguous';
  // JSON escapes can contain isolated surrogates, which indexOf could match
  // inside a code point even though they have no corresponding UTF-8 span.
  if (!needle || /[\uD800-\uDFFF]/u.test(needle)) throw new Error(error);
  let start = -1;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
    const end = i + needle.length;
    const left = (before + text.slice(Math.max(0, i - 4), i)).slice(-4);
    const right = (text.slice(end, end + 4) + after).slice(0, 4);
    if (cutsToken(left, needle) || cutsToken(needle.slice(-4), right)) continue;
    if (start !== -1) throw new Error(error);
    start = i;
    // An explicit line identifies that line, never a different line in a broad range.
    if (!unique && !region.includes('\n')) break;
  }
  if (start === -1) throw new Error(error);
  // Restore source positions before callers convert them to frozen UTF-8 bytes.
  let end = start + needle.length;
  for (const run of region.matchAll(/[ \t\r\n]{2,}/g)) {
    if (run.index! >= end) break;
    if (run.index! < start) start += run[0].length - 1;
    end += run[0].length - 1;
  }
  const literal = start - (quote.length - quote.trimStart().length);
  if (literal >= 0 && region.startsWith(quote, literal)) return { start: literal, original: quote };
  return { start, original: region.slice(start, end) };
}

/** Unit boundaries and explicit offsets can both fall inside a source token. */
export function byteQuotation(bytes: Buffer, quote: string, from: number, to: number, exact: boolean) {
  const region = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(from, to));
  // Two neighbouring Unicode code points on each side suffice for decimal punctuation.
  const before = bytes.toString('utf8', Math.max(0, from - 8), from);
  const after = bytes.toString('utf8', to, to + 8);
  if (exact) {
    if (reflow(region) !== reflow(quote) || cutsToken(before, region) || cutsToken(region.slice(-4), after))
      throw new Error('batch review anchor does not equal a complete token span in the original frozen bytes');
    return { start_byte: from, end_byte: to, quote: region };
  }
  const { start, original } = locateQuotation(region, quote, true, before, after);
  const start_byte = from + Buffer.byteLength(region.slice(0, start));
  return { start_byte, end_byte: start_byte + Buffer.byteLength(original), quote: original };
}
