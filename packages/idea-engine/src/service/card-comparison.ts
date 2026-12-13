import { payloadHash } from '../hash/payload-hash.js';

const RESOURCE_ESTIMATES = new Set([
  'estimated_difficulty', 'estimate_confidence', 'estimated_compute_hours_log10', 'required_infrastructure',
]);

/**
 * Compare scientific content at import and revision. The full card, including
 * these estimates, remains the input to every integrity and replay hash.
 */
export function cardComparisonHash(card: unknown): string {
  if (!card || typeof card !== 'object' || !('minimal_compute_plan' in card)
      || !Array.isArray(card.minimal_compute_plan)) return payloadHash(card);
  const plan = card.minimal_compute_plan.map(step => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
    return Object.fromEntries(Object.entries(step).filter(([key]) => !RESOURCE_ESTIMATES.has(key)));
  });
  return payloadHash({ ...card, minimal_compute_plan: plan });
}
