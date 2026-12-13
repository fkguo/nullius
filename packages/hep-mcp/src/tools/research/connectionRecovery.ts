import fs from 'node:fs';
import { createHash } from 'node:crypto';
import {
  ConnectionsResultSchema, FindConnectionsParamsSchema, HARD_CAP_RESULT_BYTES,
  invalidParams, upstreamError, writeBytesAtomicDurable,
  type ConnectionsResult, type FindConnectionsParams,
} from '@nullius/shared';
import { getDataRootInfo } from '../../data/dataDir.js';
import { resolvePathWithinParent } from '../../data/pathGuard.js';
import { findConnections } from './findConnections.js';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// The MCP caller passes a digest, never inline edges or a file path. Keep the
// complete observations outside the response so large failures remain resumable.
export async function queryConnections(input: FindConnectionsParams & { resume_sha256?: string }) {
  const params = FindConnectionsParamsSchema.parse(input);
  const root = getDataRootInfo();
  const file = (id: string) => resolvePathWithinParent(root.path, 'connections/' + id + '.json', 'connection observations');
  const parent = input.resume_sha256;
  let previous: ConnectionsResult | undefined;
  if (parent) {
    if (!root.project_root || !/^[a-f0-9]{64}$/.test(parent)) throw invalidParams('Invalid project recovery request');
    const location = file(parent);
    if (!fs.existsSync(location)) throw invalidParams('Missing project connection observations');
    const bytes = fs.readFileSync(location);
    if (sha256(bytes) !== parent) throw invalidParams('Connection observations have changed');
    const record = JSON.parse(bytes.toString('utf8'));
    if (record.project_root !== root.project_root || JSON.stringify(record.params) !== JSON.stringify(params)) {
      throw invalidParams('Connection inputs do not match the previous query');
    }
    previous = ConnectionsResultSchema.parse(record.result);
    if (previous.complete) throw invalidParams('No missing connections to recover');
  }
  const result = previous ? await findConnections(params, previous) : await findConnections(params);
  if (result.complete) return result;

  let resume_sha256: string | undefined;
  if (root.project_root) {
    const bytes = Buffer.from(JSON.stringify({ project_root: root.project_root, params, parent, result }));
    resume_sha256 = sha256(bytes);
    const location = file(resume_sha256);
    if (!fs.existsSync(location)) writeBytesAtomicDurable(location, bytes, 0o600);
    if (!fs.readFileSync(location).equals(bytes)) throw invalidParams('Connection observations conflict');
  }
  const missing = result.reference_lookups.filter(row =>
    row.status !== 'returned' || row.truncated_by_limit || row.unresolved_count > 0);
  const fits = Buffer.byteLength(JSON.stringify(result, null, 2)) < HARD_CAP_RESULT_BYTES / 2;
  throw upstreamError('Incomplete reference lookups. Unresolved connections cannot establish isolation.', {
    reason: 'incomplete_connections', complete: false, resume_sha256,
    missing_count: missing.length, missing_sample: missing.slice(0, 20).map(row => row.recid),
    ...(fits ? { partial_result: result } : {}),
  });
}
