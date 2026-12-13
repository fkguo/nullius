/**
 * State-touch classification for hepdata-mcp tools.
 *
 * Per the 2026-05-23 P3-C-redesign code audit, all `hepdata_*` tools dispatched
 * through the hepdata-mcp standalone dispatcher are NO_STATE_TOUCH:
 *
 *   - search / get_record / get_table → pure HTTP, no fs writes
 *   - download → stores immutable submission revisions in the configured
 *     data directory. Project routing belongs to the hep-mcp dispatcher.
 */
export function isStateTouchingHepdataMcp(_toolName: string): boolean {
  return false;
}
