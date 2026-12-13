import { describe, expect, it, vi } from 'vitest';
import { HARD_CAP_RESULT_BYTES } from '@nullius/shared';
import { getToolSpecs, handleToolCall } from '../../src/tools/index.js';

async function reply(value: unknown, name = 'hep_health', args = {}) {
  const spec = getToolSpecs('full').find(tool => tool.name === name)!;
  const stub = vi.spyOn(spec, 'handler').mockResolvedValueOnce(value as never);
  try {
    return await handleToolCall(name, args, 'full');
  } finally {
    stub.mockRestore();
  }
}

describe('structured results always fit in one complete JSON value', () => {
  it.each(['中', 'x', 'αβγ—'])('measures UTF-8 at the hard limit (%s)', async text => {
    const budget = HARD_CAP_RESULT_BYTES - Buffer.byteLength(JSON.stringify({ text: '' }));
    const unit = Buffer.byteLength(text);
    const exact = text.repeat(Math.floor(budget / unit)) + 'x'.repeat(budget % unit);
    const within = await reply({ text: exact });
    expect(within.isError).not.toBe(true);
    expect(JSON.parse(within.content[0].text)).toEqual({ text: exact });
    const over = await reply({ text: exact + text });
    expect(over.isError).toBe(true);
    expect(JSON.parse(over.content[0].text).error.data).toMatchObject({
      reason: 'result_too_large', result_bytes: HARD_CAP_RESULT_BYTES + unit, max_bytes: HARD_CAP_RESULT_BYTES,
    });
    expect(over.structuredContent).toBeUndefined();
    expect(over.content[0].text).not.toContain('�');
  });

  it('keeps the initial offset and permits a complete retry in smaller pages', async () => {
    const rows = Array.from({ length: 50 }, (_, index) => ({ id: 100 + index, title: 'x'.repeat(2200) }));
    const args = { query: 'subject', start: 100, max_results: 50 };
    const bad = await reply({ entries: rows }, 'arxiv_search', args);
    const { retry_changes } = JSON.parse(bad.content[0].text).error.data;
    expect(retry_changes.start).toBe(args.start);
    expect(retry_changes.max_results).toBeGreaterThan(0);
    expect(retry_changes.max_results).toBeLessThan(args.max_results);
    const recovered = [];
    for (let start = retry_changes.start; start < 150; start += retry_changes.max_results) {
      const entries = rows.slice(start - 100, start - 100 + retry_changes.max_results);
      const page = await reply({ entries, start, total_results: 150 }, 'arxiv_search', { ...args, ...retry_changes, start });
      expect(page.isError).not.toBe(true);
      const payload = JSON.parse(page.content[0].text);
      expect(payload.start).toBe(start);
      recovered.push(...payload.entries);
    }
    expect(recovered).toEqual(rows);
  });

  it.each([25, 201])('preserves the first INSPIRE record on a smaller page (%i)', async originalSize => {
    const bad = await reply({ text: 'x'.repeat(90000) }, 'inspire_search', { query: 'q', page: 3, size: originalSize });
    const { page, size } = JSON.parse(bad.content[0].text).error.data.retry_changes;
    expect((page - 1) * size).toBe(2 * originalSize);
    expect(size).toBeLessThan(originalSize);
  });

  it('keeps ordinary text intact', async () => {
    expect((await reply('a short note')).content[0].text).toBe('a short note');
  });
});
