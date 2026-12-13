import type { ResearchEvent } from '../model/research-event.js';
import type { ArtifactRef } from '../model/artifact.js';
import { getSchemaValidator } from '../validation/schema-registry.js';
import { RECURSIVE_EVENT_TYPES, readString } from './types.js';

export const METHOD_PLATEAU_THRESHOLD = 3;

interface Cycle {
  events: ResearchEvent[];
  strategy?: string;
  failedMethods: Map<string, { sources: string[]; streak: number }>;
  passedCheck: boolean;
}

export interface RunEvidence {
  cycles: Cycle[];
  withdrawn: Set<string>;
}

const validArtifact = getSchemaValidator('artifact_ref_v1');

function observeCycle(events: ResearchEvent[], previous?: Cycle): Cycle {
  const first = events[0];
  const strategy = first.event_type === 'strategy_selected' ? readString(first.payload, 'strategy_id') : undefined;
  const failedMethods: Cycle['failedMethods'] = new Map();
  if (!strategy) return { events, failedMethods, passedCheck: false };

  const jobs = new Map<string, { method?: string; start: string }>();
  const ambiguousJobs = new Set<string>();
  const completedJobs = new Set<string>();
  const excludedMethods = new Set<string>();
  const checks = new Map<string, 'started' | 'passed' | 'unusable'>();
  for (const { event_type, payload, event_id } of events) {
    const job = readString(payload, 'computation_id');
    if (job && event_type === 'computation_started') {
      const method = payload.strategy_ref === strategy ? readString(payload, 'method') : undefined;
      completedJobs.delete(job);
      const pending = jobs.get(job);
      if (pending || ambiguousJobs.has(job)) {
        // Overlapping starts leave no unique attempt for a terminal event.
        ambiguousJobs.add(job);
        if (pending?.method) excludedMethods.add(pending.method);
        if (method) excludedMethods.add(method);
        jobs.delete(job);
      } else {
        jobs.set(job, { method, start: event_id });
      }
    }
    if (job && (event_type === 'computation_failed' || event_type === 'computation_completed')) {
      const attempt = jobs.get(job);
      jobs.delete(job);
      if (!attempt?.method) continue;
      if (event_type === 'computation_failed') {
        const prior = previous?.strategy === strategy ? previous.failedMethods.get(attempt.method) : undefined;
        const failure = failedMethods.get(attempt.method) ?? {
          sources: [first.event_id], streak: (prior?.streak ?? 0) + 1,
        };
        failure.sources.push(attempt.start, event_id);
        failedMethods.set(attempt.method, failure);
      } else {
        excludedMethods.add(attempt.method);
        const ref = payload.artifact_ref as ArtifactRef;
        if (validArtifact(ref) && ref.uri.trim()) completedJobs.add(job);
      }
    }
    const check = readString(payload, 'verification_id');
    if (!check) continue;
    if (event_type === 'verification_started') {
      const original = readString(payload, 'original_computation_id');
      const linked = !checks.has(check) && original && completedJobs.has(original) && readString(payload, 'method');
      checks.set(check, linked ? 'started' : 'unusable');
    }
    if (event_type === 'verification_passed' || event_type === 'verification_failed') {
      const passed = event_type === 'verification_passed' && checks.get(check) === 'started'
        && readString(payload, 'deviation_report_ref');
      checks.set(check, passed ? 'passed' : 'unusable');
    }
  }

  // Retries inside a selection do not create further cycles. If this
  // method completed or is still running, its cycle is not a failed one.
  for (const method of excludedMethods) failedMethods.delete(method);
  for (const { method } of jobs.values()) if (method) failedMethods.delete(method);
  return { events, strategy, failedMethods, passedCheck: [...checks.values()].includes('passed') };
}

export function collectRunEvidence(events: readonly ResearchEvent[]): RunEvidence {
  const groups: ResearchEvent[][] = [];
  const withdrawn = new Set<string>();
  for (const event of events) {
    if (RECURSIVE_EVENT_TYPES.has(event.event_type)) continue;
    if (event.event_type === 'outcome_superseded' || event.event_type === 'outcome_revoked') {
      const id = readString(event.payload, 'outcome_id');
      if (id) withdrawn.add(id);
    }
    if (!groups.length || event.event_type === 'strategy_selected') groups.push([]);
    groups[groups.length - 1].push(event);
  }
  const cycles: Cycle[] = [];
  for (const group of groups) cycles.push(observeCycle(group, cycles.at(-1)));
  return { cycles, withdrawn };
}
