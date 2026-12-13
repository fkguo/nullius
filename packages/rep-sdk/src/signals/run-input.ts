import type { ResearchEvent } from '../model/research-event.js';
import type { ResearchSignal } from '../model/research-signal.js';
import { isShortId } from '../protocol/short-id.js';
import { formatValidationIssues } from '../validation/result.js';
import { getSchemaValidator, toValidationIssues } from '../validation/schema-registry.js';

export function assertSingleRun(
  kind: 'event' | 'signal',
  records: readonly ResearchEvent[] | readonly ResearchSignal[],
): void {
  const validate = getSchemaValidator(kind === 'event' ? 'research_event_v1' : 'research_signal_v1');
  let runId: string | undefined;
  const ids = new Set<string>();
  let previousSequence = -1;
  for (const [index, record] of records.entries()) {
    if (!validate(record)) {
      const issues = formatValidationIssues(toValidationIssues(validate.errors));
      throw new TypeError(`Invalid ${kind} at index ${index}: ${issues}`);
    }
    if (!record.run_id?.trim()) {
      throw new TypeError(`Missing run_id on ${kind} at index ${index}.`);
    }
    runId ??= record.run_id;
    if (record.run_id !== runId) {
      throw new TypeError(`Mixed run_id values in ${kind} input. Group by run_id before calling.`);
    }
    if ('event_id' in record) {
      if (record.sequence_number !== undefined) {
        if (!Number.isSafeInteger(record.sequence_number) || record.sequence_number <= previousSequence) {
          throw new TypeError(`Event sequence_number must increase within run ${runId}.`);
        }
        previousSequence = record.sequence_number;
      }
    } else {
      if (!Number.isFinite(record.confidence)) throw new TypeError('Signal confidence must be finite.');
      if (!record.source_event_ids.every(isShortId)
          || new Set(record.source_event_ids).size !== record.source_event_ids.length) {
        throw new TypeError('Signal source_event_ids must contain distinct event IDs.');
      }
    }
    const id = 'event_id' in record ? record.event_id : record.signal_id;
    if (ids.has(id)) {
      throw new TypeError(`Duplicate ${kind}_id in run ${runId}: ${id}`);
    }
    ids.add(id);
  }
}
